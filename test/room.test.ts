import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createMemoryNetwork,
  generateCode,
  host,
  join,
  normalizeCode,
  PeerodactylError,
  type GuestRoom,
  type HostRoom
} from '../src'

type Intent = { move: [number, number] }
type Event = { moved: { by: string; to: [number, number] } }
type State = { tokens: Record<string, [number, number]> }

const tick = () => new Promise<void>((r) => setTimeout(r, 0))

describe('peerodactyl', () => {
  const rooms: Array<HostRoom<any, any, any> | GuestRoom<any, any, any>> = []
  const track = <T extends HostRoom<any, any, any> | GuestRoom<any, any, any>>(r: T): T => {
    rooms.push(r)
    return r
  }

  afterEach(() => {
    for (const r of rooms.splice(0)) {
      if (r.role === 'host') r.close()
      else r.leave()
    }
    vi.useRealTimers()
  })

  it('a guest finds the host by code and gets the snapshot', async () => {
    const net = createMemoryNetwork()
    const h = track(await host<Intent, Event, State>({ transport: net.factory }))
    h.setSnapshot(() => ({ tokens: { a: [1, 2] } }))

    const g = track(await join<Intent, Event, State>({ transport: net.factory, code: h.code }))

    expect(g.hostId).toBe(h.selfId)
    expect(g.snapshot).toEqual({ tokens: { a: [1, 2] } })
    expect(h.guests).toEqual([g.selfId])
  })

  it('room codes are case-insensitive and tolerate spaces/dashes', async () => {
    const net = createMemoryNetwork()
    const h = track(await host({ transport: net.factory, code: 'ab12' }))
    expect(h.code).toBe('AB12')
    const g = track(await join({ transport: net.factory, code: ' a-b 12 ' }))
    expect(g.hostId).toBe(h.selfId)
  })

  it('intent goes to the host, event comes back to the guests', async () => {
    const net = createMemoryNetwork()
    const h = track(await host<Intent, Event>({ transport: net.factory }))
    const g1 = track(await join<Intent, Event>({ transport: net.factory, code: h.code }))
    const g2 = track(await join<Intent, Event>({ transport: net.factory, code: h.code }))

    // The host is the authority: it turns intents into events.
    h.on('intent', (intent, from) => h.broadcast({ moved: { by: from, to: intent.move } }))

    const seen1: Event[] = []
    const seen2: Event[] = []
    g1.on('event', (e) => seen1.push(e))
    g2.on('event', (e) => seen2.push(e))

    g1.sendIntent({ move: [3, 4] })
    await tick()

    const expected = { moved: { by: g1.selfId, to: [3, 4] } }
    expect(seen1).toEqual([expected])
    expect(seen2).toEqual([expected])
  })

  it('guests never talk to each other directly', async () => {
    const net = createMemoryNetwork()
    const h = track(await host<Intent, Event>({ transport: net.factory }))
    const g1 = track(await join<Intent, Event>({ transport: net.factory, code: h.code }))
    const g2 = track(await join<Intent, Event>({ transport: net.factory, code: h.code }))

    const fromHost: Event[] = []
    g2.on('event', (e) => fromHost.push(e))
    g1.sendIntent({ move: [1, 1] }) // host has no listener: nothing must reach g2
    await tick()

    expect(fromHost).toEqual([])
  })

  it('sendTo reaches a single guest only', async () => {
    const net = createMemoryNetwork()
    const h = track(await host<Intent, Event>({ transport: net.factory }))
    const g1 = track(await join<Intent, Event>({ transport: net.factory, code: h.code }))
    const g2 = track(await join<Intent, Event>({ transport: net.factory, code: h.code }))

    const a: Event[] = []
    const b: Event[] = []
    g1.on('event', (e) => a.push(e))
    g2.on('event', (e) => b.push(e))

    h.sendTo(g2.selfId, { moved: { by: 'host', to: [9, 9] } })
    await tick()

    expect(a).toEqual([])
    expect(b).toHaveLength(1)
  })

  it('broadcastSnapshot resyncs every guest', async () => {
    const net = createMemoryNetwork()
    const h = track(await host<Intent, Event, State>({ transport: net.factory }))
    let n = 0
    h.setSnapshot(() => ({ tokens: { a: [n, n] } }))
    const g = track(await join<Intent, Event, State>({ transport: net.factory, code: h.code }))

    const snaps: State[] = []
    g.on('snapshot', (s) => snaps.push(s))
    n = 5
    h.broadcastSnapshot()
    await tick()

    expect(snaps).toEqual([{ tokens: { a: [5, 5] } }])
  })

  it('emits guestJoin / guestLeave on the host', async () => {
    const net = createMemoryNetwork()
    const h = track(await host({ transport: net.factory }))
    const joined: string[] = []
    const left: string[] = []
    h.on('guestJoin', (id) => joined.push(id))
    h.on('guestLeave', (id) => left.push(id))

    const g = await join({ transport: net.factory, code: h.code })
    expect(joined).toEqual([g.selfId])

    g.leave()
    await tick()
    expect(left).toEqual([g.selfId])
    expect(h.guests).toEqual([])
  })

  it('guests learn when the host closes', async () => {
    const net = createMemoryNetwork()
    const h = await host({ transport: net.factory })
    const g = track(await join({ transport: net.factory, code: h.code }))
    const onHostLeft = vi.fn()
    g.on('hostLeft', onHostLeft)

    h.close()
    await tick()

    expect(onHostLeft).toHaveBeenCalledTimes(1)
  })

  it('rejects with room-full when maxGuests is reached', async () => {
    const net = createMemoryNetwork()
    const h = track(await host({ transport: net.factory, maxGuests: 1 }))
    track(await join({ transport: net.factory, code: h.code }))

    await expect(join({ transport: net.factory, code: h.code })).rejects.toMatchObject({
      code: 'room-full'
    })
    expect(h.guests).toHaveLength(1)
  })

  it('times out with host-not-found when nobody hosts that code', async () => {
    vi.useFakeTimers()
    const net = createMemoryNetwork()
    const p = join({ transport: net.factory, code: 'NOPE', timeoutMs: 3000 })
    const assertion = expect(p).rejects.toBeInstanceOf(PeerodactylError)
    await vi.advanceTimersByTimeAsync(3100)
    await assertion
    // The failed attempt must not leave a ghost peer in the room.
    expect(net.size('NOPE')).toBe(0)
  })

  it('a different protocol version is rejected', async () => {
    const net = createMemoryNetwork()
    const h = track(await host({ transport: net.factory }))

    // Hand-rolled guest that speaks "v999".
    const t = await net.factory(h.code)
    const reasons: unknown[] = []
    t.onMessage((m) => reasons.push(m))
    t.onPeerJoin(() => t.send({ p: 'peerodactyl', v: 999, t: 'hello' }))
    await tick()
    await tick()

    expect(reasons).toContainEqual(
      expect.objectContaining({ t: 'reject', reason: 'version' })
    )
    expect(h.guests).toEqual([])
    t.leave()
  })

  it('ignores intents from peers that never joined', async () => {
    const net = createMemoryNetwork()
    const h = track(await host<Intent>({ transport: net.factory }))
    const onIntent = vi.fn()
    h.on('intent', onIntent)

    const stranger = await net.factory(h.code)
    stranger.send({ p: 'peerodactyl', v: 1, t: 'intent', d: { move: [0, 0] } })
    await tick()

    expect(onIntent).not.toHaveBeenCalled()
    stranger.leave()
  })

  it('kick() removes a guest and tells it the host is gone', async () => {
    const net = createMemoryNetwork()
    const h = track(await host({ transport: net.factory }))
    const g = track(await join({ transport: net.factory, code: h.code }))
    const onHostLeft = vi.fn()
    g.on('hostLeft', onHostLeft)

    h.kick(g.selfId)
    await tick()

    expect(h.guests).toEqual([])
    expect(onHostLeft).toHaveBeenCalledTimes(1)
  })

  it('a throwing listener does not break the room', async () => {
    const net = createMemoryNetwork()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const h = track(await host<Intent, Event>({ transport: net.factory }))
    const g = track(await join<Intent, Event>({ transport: net.factory, code: h.code }))

    const good = vi.fn()
    h.on('intent', () => {
      throw new Error('boom')
    })
    h.on('intent', good)

    g.sendIntent({ move: [1, 1] })
    await tick()

    expect(good).toHaveBeenCalledTimes(1)
    errorSpy.mockRestore()
  })

  it('debug mode screams, silent mode does not', async () => {
    const net = createMemoryNetwork()
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})

    track(await host({ transport: net.factory, code: 'QUIET' }))
    expect(spy).not.toHaveBeenCalled()

    track(await host({ transport: net.factory, code: 'LOUD', debug: true, screams: { hostStarted: 'RAWR!' } }))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(String(spy.mock.calls[0]?.[0])).toContain('RAWR!')
    spy.mockRestore()
  })
})

describe('room codes', () => {
  it('generates readable codes without ambiguous characters', () => {
    for (let i = 0; i < 200; i++) {
      const c = generateCode()
      expect(c).toMatch(/^[A-HJKMNP-Z2-9]{4}$/)
    }
  })

  it('normalizes input', () => {
    expect(normalizeCode('  ab-cd ')).toBe('ABCD')
  })
})
