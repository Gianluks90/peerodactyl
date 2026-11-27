import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryNetwork, PeerodactylClient, PeerodactylError } from '../src'

type Intent = { move: number }
type Event = { moved: { id: string; to: number } }
type State = { pos: Record<string, number> }

const TIMING = { heartbeatMs: 1000, timeoutMs: 3000, graceMs: 5000, storageKey: false as const }
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const clients: PeerodactylClient<any, any, any>[] = []

function make(net = createMemoryNetwork(), extra = {}) {
  const c = new PeerodactylClient<Intent, Event, State>({ transport: net.factory, ...TIMING, ...extra })
  clients.push(c)
  return c
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  for (const c of clients.splice(0)) c.leave()
  vi.useRealTimers()
})

describe('PeerodactylClient', () => {
  it('starts idle', () => {
    const c = make()
    expect(c.state.status).toBe('idle')
    expect(c.state.players).toEqual([])
  })

  it('host and guest use the same API and the host plays by its own rules', async () => {
    const net = createMemoryNetwork()
    const host = make(net)
    const guest = make(net)
    const pos: Record<string, number> = {}
    host.setSnapshot(() => ({ pos }))
    // The single place where intents are validated, for guests and the host alike.
    host.on('intent', ({ move }, from) => {
      if (move > 5) return
      pos[from] = move
      host.broadcast({ moved: { id: from, to: move } })
    })

    const code = await host.hostRoom()
    expect(host.state).toMatchObject({ status: 'hosting', role: 'host', code, hostId: host.state.selfId })
    await guest.joinRoom(code)
    await advance(50)
    expect(guest.state).toMatchObject({ status: 'connected', role: 'guest', code })
    expect(host.state.players.map((p) => p.id).sort()).toEqual([host.state.selfId, guest.state.selfId].sort())

    // One `event` handler on both sides applies the same events.
    const applied: Record<string, Event[]> = { host: [], guest: [] }
    host.on('event', (e) => applied['host']!.push(e))
    guest.on('event', (e) => applied['guest']!.push(e))

    guest.sendIntent({ move: 3 })
    await advance(50)
    host.sendIntent({ move: 4 }) // the host plays too
    host.sendIntent({ move: 99 }) // refused by the host's own rule
    await advance(50)

    const expected = [
      { moved: { id: guest.state.selfId, to: 3 } },
      { moved: { id: host.state.selfId, to: 4 } }
    ]
    expect(applied['host']).toEqual(expected)
    expect(applied['guest']).toEqual(expected)
  })

  it('state notifies subscribers with a new object each time', async () => {
    const net = createMemoryNetwork()
    const host = make(net)
    const seen: string[] = []
    host.subscribe((s) => seen.push(s.status))
    const code = await host.hostRoom()
    expect(seen).toEqual(['connecting', 'hosting'])

    const guest = make(net)
    const before = host.state
    await guest.joinRoom(code)
    await advance(50)
    expect(host.state).not.toBe(before)
    expect(host.state.players).toHaveLength(2)
  })

  it('shows away guests and brings them back', async () => {
    const net = createMemoryNetwork()
    const transports: string[] = []
    const factory = async (r: string) => {
      const t = await net.factory(r)
      transports.push(t.selfId)
      return t
    }
    const host = new PeerodactylClient<Intent, Event, State>({ transport: factory, ...TIMING })
    const guest = new PeerodactylClient<Intent, Event, State>({ transport: factory, ...TIMING })
    clients.push(host, guest)
    const code = await host.hostRoom()
    await guest.joinRoom(code)
    await advance(50)

    const steps: string[] = []
    guest.on('reconnecting', () => steps.push('reconnecting'))
    guest.on('reconnected', (r) => steps.push(`reconnected:${r}`))
    net.partition(transports[1]!)
    await advance(3700)
    expect(host.state.players.find((p) => !p.isHost)?.away).toBe(true)

    await advance(3000)
    expect(steps).toEqual(['reconnecting', 'reconnected:true'])
    expect(guest.state.status).toBe('connected')
    expect(host.state.players.every((p) => !p.away)).toBe(true)
    expect(host.state.players).toHaveLength(2)
  })

  it('guest receives snapshots into state', async () => {
    const net = createMemoryNetwork()
    const host = make(net)
    const guest = make(net)
    host.setSnapshot(() => ({ pos: { a: 1 } }))
    const code = await host.hostRoom()
    await guest.joinRoom(code)
    expect(guest.state.snapshot).toEqual({ pos: { a: 1 } })
  })

  it('ended: reports why the room is over and goes back to idle', async () => {
    const net = createMemoryNetwork()
    const host = make(net)
    const guest = make(net)
    const code = await host.hostRoom()
    await guest.joinRoom(code)
    const ended = vi.fn()
    guest.on('ended', ended)
    host.leave()
    await advance(100)
    expect(ended).toHaveBeenCalledWith('closed')
    expect(guest.state).toMatchObject({ status: 'idle', endedReason: 'closed' })
  })

  it('kick() ends the room for that guest with "kicked"', async () => {
    const net = createMemoryNetwork()
    const host = make(net)
    const guest = make(net)
    const code = await host.hostRoom()
    await guest.joinRoom(code)
    await advance(50)
    host.kick(guest.state.selfId!)
    await advance(100)
    expect(guest.state.endedReason).toBe('kicked')
  })

  it('joinRoom rejects with a typed error when the room does not exist', async () => {
    const guest = make(createMemoryNetwork(), { joinTimeoutMs: 500 })
    const p = guest.joinRoom('NOPE').catch((e) => e)
    await advance(1000)
    const err = await p
    expect(err).toBeInstanceOf(PeerodactylError)
    expect(err.code).toBe('host-not-found')
    expect(guest.state.status).toBe('idle')
  })

  it('leave() is safe anytime and a guest leaving frees its seat', async () => {
    const net = createMemoryNetwork()
    const host = make(net)
    const guest = make(net)
    host.leave() // nothing to leave
    const code = await host.hostRoom()
    await guest.joinRoom(code)
    await advance(50)
    guest.leave()
    await advance(100)
    expect(guest.state.status).toBe('idle')
    expect(host.state.players).toHaveLength(1)
  })

  it('hosting again closes the previous room', async () => {
    const net = createMemoryNetwork()
    const host = make(net)
    const first = await host.hostRoom()
    const second = await host.hostRoom()
    expect(second).not.toBe(first)
    expect(host.state.code).toBe(second)
  })
})

describe('rejoin after a reload', () => {
  const store = new Map<string, string>()
  beforeEach(() => {
    store.clear()
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k)
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('a fresh client gets the same seat back; leaving clears the memory', async () => {
    const net = createMemoryNetwork()
    const host = make(net)
    const code = await host.hostRoom()

    const first = make(net, { storageKey: 'pd' })
    await first.joinRoom(code)
    const sid = first.state.selfId
    expect(first.savedSession).toEqual({ code, sessionId: sid })
    // Page dies without a goodbye: simulate by dropping the client without leave().
    clients.splice(clients.indexOf(first), 1)

    const second = make(net, { storageKey: 'pd' }) // the "reloaded page"
    expect(await second.rejoin()).toBe(true)
    expect(second.state.selfId).toBe(sid)
    expect(second.state.resumed).toBe(true)
    await advance(50)
    expect(host.state.players).toHaveLength(2)

    second.leave()
    expect(second.savedSession).toBeNull()
    expect(await second.rejoin()).toBe(false)
  })

  it('rejoin() forgets a room that is gone', async () => {
    store.set('pd', JSON.stringify({ code: 'GONE', sid: 'x' }))
    const c = make(createMemoryNetwork(), { storageKey: 'pd', joinTimeoutMs: 300 })
    const p = c.rejoin()
    await advance(600)
    expect(await p).toBe(false)
    expect(c.savedSession).toBeNull()
  })
})
