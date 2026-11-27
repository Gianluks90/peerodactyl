import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createMemoryNetwork,
  host,
  join,
  PROTOCOL_VERSION,
  type GuestRoom,
  type HostRoom,
  type Transport
} from '../src'

type Intent = { move: number }
type Event = { moved: number }
type State = { n: number }

// Short timings so the scenarios stay readable: ping every 1s, away after 3s of silence.
const TIMING = { heartbeatMs: 1000, timeoutMs: 3000, graceMs: 5000 }
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

const open: Array<HostRoom<any, any, any> | GuestRoom<any, any, any>> = []
const track = <T extends HostRoom<any, any, any> | GuestRoom<any, any, any>>(r: T): T => {
  open.push(r)
  return r
}

/** A memory network that remembers every transport it creates, in order. */
function setup() {
  const net = createMemoryNetwork()
  const created: Transport[] = []
  const factory = async (roomId: string) => {
    const t = await net.factory(roomId)
    created.push(t)
    return t
  }
  return { net, created, factory }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  for (const r of open.splice(0)) {
    if (r.role === 'host') r.close()
    else r.leave()
  }
  vi.useRealTimers()
})

describe('heartbeat', () => {
  it('keeps a quiet but healthy connection alive and measures latency', async () => {
    const { factory } = setup()
    const h = track(await host({ transport: factory, ...TIMING }))
    const g = track(await join({ transport: factory, code: h.code }))
    const away = vi.fn()
    const reconnecting = vi.fn()
    h.on('guestAway', away)
    g.on('reconnecting', reconnecting)

    expect(g.latency).toBeNull()
    await advance(30_000) // ten times the timeout, nobody says a word

    expect(away).not.toHaveBeenCalled()
    expect(reconnecting).not.toHaveBeenCalled()
    expect(g.state).toBe('connected')
    expect(h.guests).toEqual([g.selfId])
    expect(g.latency).not.toBeNull()
  })

  it('the guest follows the heartbeat pace announced by the host', async () => {
    const { factory } = setup()
    const h = track(await host({ transport: factory, heartbeatMs: 400, timeoutMs: 1200 }))
    const g = track(await join({ transport: factory, code: h.code }))
    await advance(500)
    expect(g.latency).not.toBeNull() // a 5s default pace would not have pinged yet
  })
})

describe('away and grace period', () => {
  it('a frozen guest is marked away, then removed once the grace period ends', async () => {
    const { factory, net, created } = setup()
    const h = track(await host({ transport: factory, ...TIMING }))
    const g = track(await join({ transport: factory, code: h.code, reconnect: false }))
    const id = g.selfId
    const away = vi.fn()
    const leave = vi.fn()
    h.on('guestAway', away)
    h.on('guestLeave', leave)

    net.partition(created[1]!.selfId) // signal lost: nobody gets notified
    await advance(4000)

    expect(away).toHaveBeenCalledWith(id)
    expect(h.awayGuests).toEqual([id])
    expect(h.guests).toEqual([])
    expect(leave).not.toHaveBeenCalled() // the seat is still held

    await advance(6000)
    expect(leave).toHaveBeenCalledWith(id, 'timeout')
    expect(h.awayGuests).toEqual([])
  })

  it('the seat of an away guest stays reserved', async () => {
    const { factory, net, created } = setup()
    const h = track(await host({ transport: factory, ...TIMING, maxGuests: 1 }))
    track(await join({ transport: factory, code: h.code, reconnect: false }))

    net.kill(created[1]!.selfId)
    await advance(100)
    expect(h.awayGuests).toHaveLength(1)

    await expect(join({ transport: factory, code: h.code })).rejects.toMatchObject({
      code: 'room-full'
    })
  })

  it('an explicit leave frees the seat at once, without waiting for the grace period', async () => {
    const { factory } = setup()
    const h = track(await host({ transport: factory, ...TIMING }))
    const g = await join({ transport: factory, code: h.code })
    const away = vi.fn()
    const leave = vi.fn()
    h.on('guestAway', away)
    h.on('guestLeave', leave)

    g.leave()
    await advance(100)

    expect(leave).toHaveBeenCalledWith(g.selfId, 'bye')
    expect(away).not.toHaveBeenCalled()
    expect(h.awayGuests).toEqual([])
  })

  it('kick() removes the guest and tells it why', async () => {
    const { factory } = setup()
    const h = track(await host({ transport: factory, ...TIMING }))
    const g = track(await join({ transport: factory, code: h.code }))
    const hostLeft = vi.fn()
    const leave = vi.fn()
    g.on('hostLeft', hostLeft)
    h.on('guestLeave', leave)

    h.kick(g.selfId)
    await advance(100)

    expect(hostLeft).toHaveBeenCalledWith('kicked')
    expect(leave).toHaveBeenCalledWith(g.selfId, 'kicked')
  })
})

describe('automatic reconnection', () => {
  it('a guest that lost its connection gets back in by itself and keeps its seat', async () => {
    const { factory, net, created } = setup()
    const h = track(await host<Intent, Event, State>({ transport: factory, ...TIMING }))
    h.setSnapshot(() => ({ n: 1 }))
    const g = track(await join<Intent, Event, State>({ transport: factory, code: h.code }))
    const id = g.selfId

    const steps: string[] = []
    g.on('reconnecting', () => steps.push('reconnecting'))
    g.on('reconnected', (resumed) => steps.push(`reconnected:${resumed}`))
    const leave = vi.fn()
    h.on('guestLeave', leave)
    const intents: Array<[Intent, string]> = []
    h.on('intent', (i, from) => intents.push([i, from]))

    net.partition(created[1]!.selfId) // frozen connection, never heals
    await advance(6000)

    expect(steps).toEqual(['reconnecting', 'reconnected:true'])
    expect(g.state).toBe('connected')
    expect(g.selfId).toBe(id) // same identity
    expect(h.guests).toEqual([id]) // same seat, no duplicate
    expect(h.awayGuests).toEqual([])
    expect(leave).not.toHaveBeenCalled()

    g.sendIntent({ move: 9 }) // and it works again, as the same guest
    await advance(100)
    expect(intents).toEqual([[{ move: 9 }, id]])
  })

  it('a connection that dies without a goodbye is noticed by the host at once, and healed later', async () => {
    const { factory, net, created } = setup()
    const h = track(await host({ transport: factory, ...TIMING }))
    const g = track(await join({ transport: factory, code: h.code }))
    const events: string[] = []
    h.on('guestAway', () => events.push('away'))
    h.on('guestBack', () => events.push('back'))

    net.kill(created[1]!.selfId)
    await advance(100)
    expect(events).toEqual(['away']) // no need to wait for the heartbeat timeout

    await advance(8000)
    expect(events).toEqual(['away', 'back'])
    expect(g.state).toBe('connected')
    expect(h.guests).toEqual([g.selfId])
  })

  it('what the guest missed while away is replaced by a fresh snapshot', async () => {
    const { factory, net, created } = setup()
    let n = 0
    const h = track(await host<Intent, Event, State>({ transport: factory, ...TIMING }))
    h.setSnapshot(() => ({ n }))
    const g = track(await join<Intent, Event, State>({ transport: factory, code: h.code }))
    const snapshots: State[] = []
    const events: Event[] = []
    g.on('snapshot', (s) => snapshots.push(s))
    g.on('event', (e) => events.push(e))
    expect(g.snapshot).toEqual({ n: 0 })

    net.partition(created[1]!.selfId)
    n = 5
    h.broadcast({ moved: 1 }) // lost in the void
    await advance(6000)

    expect(events).toEqual([])
    expect(snapshots.at(-1)).toEqual({ n: 5 })
    expect(g.snapshot).toEqual({ n: 5 })
  })

  it('after a long absence the guest gets a fresh seat and is told it was not resumed', async () => {
    const { factory, net, created } = setup()
    const h = track(await host({ transport: factory, ...TIMING, graceMs: 200 }))
    const g = track(await join({ transport: factory, code: h.code }))
    const hostEvents: string[] = []
    h.on('guestAway', () => hostEvents.push('away'))
    h.on('guestLeave', (_id, reason) => hostEvents.push(`leave:${reason}`))
    h.on('guestJoin', () => hostEvents.push('join'))
    const reconnected = vi.fn()
    g.on('reconnected', reconnected)

    net.partition(created[1]!.selfId)
    await advance(8000)

    expect(hostEvents).toEqual(['away', 'leave:timeout', 'join'])
    expect(reconnected).toHaveBeenCalledWith(false)
    expect(h.guests).toEqual([g.selfId])
  })

  it('if the host never comes back the guest gives up with hostLeft("lost")', async () => {
    const { factory, net, created } = setup()
    const h = track(await host({ transport: factory, ...TIMING }))
    const g = track(await join({ transport: factory, code: h.code, reconnectTimeoutMs: 8000 }))
    const reconnecting = vi.fn()
    const hostLeft = vi.fn()
    g.on('reconnecting', reconnecting)
    g.on('hostLeft', hostLeft)

    net.partition(created[0]!.selfId) // the host froze
    await advance(20_000)

    expect(reconnecting).toHaveBeenCalledTimes(1)
    expect(hostLeft).toHaveBeenCalledTimes(1)
    expect(hostLeft).toHaveBeenCalledWith('lost')
    expect(g.state).toBe('closed')
  })

  it('with reconnect:false a lost connection ends the session right away', async () => {
    const { factory, net, created } = setup()
    const h = track(await host({ transport: factory, ...TIMING }))
    const g = track(await join({ transport: factory, code: h.code, reconnect: false }))
    const reconnecting = vi.fn()
    const hostLeft = vi.fn()
    g.on('reconnecting', reconnecting)
    g.on('hostLeft', hostLeft)

    net.partition(created[0]!.selfId)
    await advance(5000)

    expect(reconnecting).not.toHaveBeenCalled()
    expect(hostLeft).toHaveBeenCalledWith('lost')
  })

  it('when the host closes the room guests are told at once and do not try to reconnect', async () => {
    const { factory } = setup()
    const h = await host({ transport: factory, ...TIMING })
    const g = track(await join({ transport: factory, code: h.code }))
    const reconnecting = vi.fn()
    const hostLeft = vi.fn()
    g.on('reconnecting', reconnecting)
    g.on('hostLeft', hostLeft)

    h.close()
    await advance(20_000)

    expect(hostLeft).toHaveBeenCalledTimes(1)
    expect(hostLeft).toHaveBeenCalledWith('closed')
    expect(reconnecting).not.toHaveBeenCalled()
  })
})

describe('session id (page reload)', () => {
  it('rejoining with the same sessionId gives the seat back instead of a new one', async () => {
    const { factory, net, created } = setup()
    const h = track(await host({ transport: factory, ...TIMING }))
    const events: string[] = []
    h.on('guestJoin', () => events.push('join'))
    h.on('guestAway', () => events.push('away'))
    h.on('guestBack', () => events.push('back'))

    // The old page, which dies without saying goodbye (reload / crash)...
    const old = track(
      await join({ transport: factory, code: h.code, sessionId: 'my-session', reconnect: false })
    )
    expect(old.resumed).toBe(false)
    net.kill(created[1]!.selfId)
    await advance(100)

    // ...and the fresh page that remembered the id.
    const fresh = track(await join({ transport: factory, code: h.code, sessionId: 'my-session' }))

    expect(fresh.resumed).toBe(true)
    expect(fresh.selfId).toBe('my-session')
    expect(events).toEqual(['join', 'away', 'back'])
    expect(h.guests).toEqual(['my-session'])
  })
})

describe('away guest on its original connection', () => {
  /** A hand-driven peer so we can speak the protocol exactly when we want. */
  async function rawPeer(factory: (r: string) => Promise<Transport>, code: string, sid: string) {
    const t = await factory(code)
    const inbox: any[] = []
    t.onMessage((m) => inbox.push(m))
    t.onPeerJoin(() => t.send({ p: 'peerodactyl', v: PROTOCOL_VERSION, t: 'hello', sid }))
    return { t, inbox }
  }

  it('any sign of life brings it back and re-syncs it', async () => {
    const { factory, net } = setup()
    const h = track(await host<Intent, Event, State>({ transport: factory, ...TIMING }))
    h.setSnapshot(() => ({ n: 3 }))
    const events: string[] = []
    h.on('guestJoin', () => events.push('join'))
    h.on('guestAway', () => events.push('away'))
    h.on('guestBack', () => events.push('back'))

    const raw = await rawPeer(factory, h.code, 'raw-1')
    await advance(50)
    expect(raw.inbox.find((m) => m.t === 'welcome')).toMatchObject({ resumed: false })

    net.partition(raw.t.selfId)
    await advance(4000)
    expect(events).toEqual(['join', 'away'])

    net.heal(raw.t.selfId)
    raw.inbox.length = 0
    raw.t.send({ p: 'peerodactyl', v: PROTOCOL_VERSION, t: 'ping', n: 1, ts: Date.now() })
    await advance(50)

    expect(events).toEqual(['join', 'away', 'back'])
    expect(raw.inbox.map((m) => m.t).sort()).toEqual(['pong', 'welcome'])
    expect(raw.inbox.find((m) => m.t === 'welcome')).toMatchObject({
      resumed: true,
      snapshot: { n: 3 }
    })
  })

  it('once a seat moves to a new connection the old one is ignored', async () => {
    const { factory } = setup()
    const h = track(await host<Intent>({ transport: factory, ...TIMING }))
    const intents: string[] = []
    h.on('intent', (i) => intents.push(`move:${i.move}`))

    const oldPeer = await rawPeer(factory, h.code, 'same-seat')
    await advance(50)
    const newPeer = await rawPeer(factory, h.code, 'same-seat') // reconnected on a new connection
    await advance(50)

    const intent = (move: number) => ({ p: 'peerodactyl', v: PROTOCOL_VERSION, t: 'intent', d: { move } })
    oldPeer.t.send(intent(1)) // stale connection
    newPeer.t.send(intent(2))
    await advance(50)

    expect(intents).toEqual(['move:2'])
    expect(h.guests).toEqual(['same-seat'])
  })
})
