import { joinRoom as realJoinRoom } from 'trystero'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  broadcastChannelTransport,
  host,
  join,
  trysteroTransport,
  type GuestRoom,
  type HostRoom
} from '../src'

type Intent = { move: number }
type Event = { moved: number }

const wait = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms))

const open: Array<HostRoom<any, any, any> | GuestRoom<any, any, any>> = []
const track = <T extends HostRoom<any, any, any> | GuestRoom<any, any, any>>(r: T): T => {
  open.push(r)
  return r
}
afterEach(() => {
  for (const r of open.splice(0)) {
    if (r.role === 'host') r.close()
    else r.leave()
  }
})

/** Shared host/guest scenario, run against any transport. */
async function scenario(factory: Parameters<typeof host>[0]['transport']) {
  const h = track(await host<Intent, Event, { n: number }>({ transport: factory }))
  h.setSnapshot(() => ({ n: 7 }))
  h.on('intent', (i) => h.broadcast({ moved: i.move * 2 }))

  const g = track(await join<Intent, Event, { n: number }>({ transport: factory, code: h.code }))
  expect(g.hostId).toBe(h.selfId)
  expect(g.snapshot).toEqual({ n: 7 })

  const seen: Event[] = []
  g.on('event', (e) => seen.push(e))
  g.sendIntent({ move: 21 })
  await wait()
  expect(seen).toEqual([{ moved: 42 }])

  const joined = vi.fn()
  const left = vi.fn()
  h.on('guestJoin', joined)
  h.on('guestLeave', left)
  const g2 = await join({ transport: factory, code: h.code })
  expect(joined).toHaveBeenCalledWith(g2.selfId)
  g2.leave()
  await wait()
  expect(left).toHaveBeenCalledWith(g2.selfId, 'bye')

  const hostLeft = vi.fn()
  g.on('hostLeft', hostLeft)
  h.close()
  await wait()
  expect(hostLeft).toHaveBeenCalledTimes(1)
}

describe('broadcastChannelTransport (real BroadcastChannel)', () => {
  it('runs the full host/guest scenario across channels', async () => {
    await scenario(broadcastChannelTransport({ prefix: 'pd-test-a' }))
  })

  it('does not leak between prefixes', async () => {
    const h = track(await host({ transport: broadcastChannelTransport({ prefix: 'pd-test-b1' }), code: 'ZZZZ' }))
    await expect(
      join({
        transport: broadcastChannelTransport({ prefix: 'pd-test-b2' }),
        code: 'ZZZZ',
        timeoutMs: 150
      })
    ).rejects.toMatchObject({ code: 'host-not-found' })
    expect(h.guests).toEqual([])
  })
})

/**
 * A fake Trystero with the same shape as the real v0.27 Room API
 * (joinRoom(config, roomId), makeAction().send/onMessage, onPeerJoin with
 * replay, async getSelf/leave). It lets us test the adapter without network.
 */
function createFakeTrystero() {
  type Handler = (data: unknown, ctx: { peerId: string }) => unknown
  interface FakeRoom {
    id: string
    handlers: Map<string, Set<Handler>>
    joinHandlers: Set<(c: { peerId: string }) => unknown>
    leaveHandlers: Set<(c: { peerId: string }) => unknown>
    connected: Set<string>
  }
  const rooms = new Map<string, Map<string, FakeRoom>>()
  let n = 0
  const configs: Array<{ appId: string }> = []

  const joinRoom = (config: { appId: string }, roomId: string) => {
    configs.push(config)
    const key = `${config.appId}/${roomId}`
    let members = rooms.get(key)
    if (!members) rooms.set(key, (members = new Map()))
    const all = members

    const me: FakeRoom = {
      id: `peer-${++n}`,
      handlers: new Map(),
      joinHandlers: new Set(),
      leaveHandlers: new Set(),
      connected: new Set()
    }
    const existing = [...all.values()]
    all.set(me.id, me)

    // Connections take a moment, like real WebRTC.
    setTimeout(() => {
      for (const other of existing) {
        if (!all.has(other.id) || !all.has(me.id)) continue
        me.connected.add(other.id)
        other.connected.add(me.id)
        for (const h of [...me.joinHandlers]) h({ peerId: other.id })
        for (const h of [...other.joinHandlers]) h({ peerId: me.id })
      }
    }, 5)

    return {
      getSelf: async () => ({ peerId: me.id }),
      makeAction: (ns: string) => ({
        send: async (data: unknown, opts?: { target?: string | string[] | null }) => {
          const copy = structuredClone(data)
          const target = opts?.target
          const ids =
            target == null ? [...me.connected] : Array.isArray(target) ? target : [target]
          for (const id of ids) {
            const peer = all.get(id)
            if (!peer || !me.connected.has(id)) continue
            setTimeout(() => {
              for (const h of [...(peer.handlers.get(ns) ?? [])]) h(copy, { peerId: me.id })
            }, 0)
          }
        },
        onMessage: (h: Handler) => {
          let set = me.handlers.get(ns)
          if (!set) me.handlers.set(ns, (set = new Set()))
          set.add(h)
          return () => set!.delete(h)
        }
      }),
      onPeerJoin: (h: (c: { peerId: string }) => unknown, opts?: { replay?: boolean }) => {
        me.joinHandlers.add(h)
        if (opts?.replay) for (const id of me.connected) h({ peerId: id })
        return () => me.joinHandlers.delete(h)
      },
      onPeerLeave: (h: (c: { peerId: string }) => unknown) => {
        me.leaveHandlers.add(h)
        return () => me.leaveHandlers.delete(h)
      },
      leave: async () => {
        all.delete(me.id)
        for (const id of me.connected) {
          const peer = all.get(id)
          if (!peer) continue
          peer.connected.delete(me.id)
          for (const h of [...peer.leaveHandlers]) h({ peerId: me.id })
        }
      }
    }
  }
  return { joinRoom, configs }
}

describe('trysteroTransport (fake Trystero v0.27 shape)', () => {
  it('runs the full host/guest scenario', async () => {
    const fake = createFakeTrystero()
    await scenario(trysteroTransport(fake.joinRoom, { appId: 'pd-test' }))
  })

  it('passes the config through and uses selfId from getSelf()', async () => {
    const fake = createFakeTrystero()
    const factory = trysteroTransport(fake.joinRoom, { appId: 'my-app' })
    const h = track(await host({ transport: factory }))
    expect(h.selfId).toMatch(/^peer-\d+$/)
    expect(fake.configs[0]).toEqual({ appId: 'my-app' })
  })

  it('keeps apps with different appId apart', async () => {
    const fake = createFakeTrystero()
    const h = track(
      await host({ transport: trysteroTransport(fake.joinRoom, { appId: 'app-1' }), code: 'ROOM' })
    )
    await expect(
      join({
        transport: trysteroTransport(fake.joinRoom, { appId: 'app-2' }),
        code: 'ROOM',
        timeoutMs: 150
      })
    ).rejects.toMatchObject({ code: 'host-not-found' })
    expect(h.guests).toEqual([])
  })

  it('accepts the real Trystero joinRoom (type check only, no network)', () => {
    const factory = trysteroTransport(realJoinRoom, { appId: 'type-check' })
    expect(typeof factory).toBe('function')
  })
})

describe('trysteroTransport turnUrl', () => {
  it('fetches TURN servers and merges them into the config', async () => {
    const fake = createFakeTrystero()
    const servers = [{ urls: ['turn:t.example:443'], username: 'u', credential: 'c' }]
    const factory = trysteroTransport(
      fake.joinRoom,
      { appId: 'turn-app' },
      { turnUrl: 'https://w.example/turn-ok', fetch: async () => ({ ok: true, json: async () => servers }) }
    )
    const t = await factory('ROOM')
    expect((fake.configs[0] as any).turnConfig).toEqual(servers)
    t.leave()
  })

  it('carries on without TURN if the endpoint fails', async () => {
    const fake = createFakeTrystero()
    const factory = trysteroTransport(
      fake.joinRoom,
      { appId: 'turn-app' },
      { turnUrl: 'https://w.example/turn-bad', fetch: async () => { throw new Error('offline') } }
    )
    const t = await factory('ROOM')
    expect((fake.configs[0] as any).turnConfig).toBeUndefined()
    t.leave()
  })
})
