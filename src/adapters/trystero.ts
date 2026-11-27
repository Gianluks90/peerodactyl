import type { Transport, TransportFactory, Unsub } from '../transport'

/**
 * The slice of Trystero's Room API (v0.27+) that peerodactyl uses. Declared
 * structurally on purpose: peerodactyl does NOT depend on Trystero, you hand it
 * whichever `joinRoom` you like (Nostr, MQTT, BitTorrent, Firebase...).
 */
interface TrysteroRoomLike {
  makeAction(namespace: string): {
    send(data: unknown, options?: { target?: string | string[] | null }): Promise<void>
    onMessage(handler: (data: unknown, context: { peerId: string }) => unknown): () => void
  }
  onPeerJoin(
    handler: (context: { peerId: string }) => unknown,
    options?: { replay?: boolean }
  ): () => void
  onPeerLeave(handler: (context: { peerId: string }) => unknown): () => void
  getSelf(): Promise<{ peerId: string }>
  leave(): Promise<void>
}

export interface TrysteroTransportOptions {
  /** Name of the Trystero action used to carry peerodactyl messages. Default: 'pd'. */
  action?: string
  /**
   * URL of a tiny endpoint (e.g. a Cloudflare Worker) that returns a JSON array of TURN servers:
   * `[{ urls, username, credential }]`. Fetched when the room opens, so secrets never ship in your app.
   * If it fails, peerodactyl carries on without TURN (direct connections still work).
   */
  turnUrl?: string
  /** Custom fetch, mainly for tests. Default: global fetch. */
  fetch?: (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }>
}

type TurnServer = { urls: string | string[]; username?: string; credential?: string }
const TURN_CACHE_MS = 30 * 60_000
const turnCache = new Map<string, { at: number; servers: TurnServer[] }>()

async function loadTurn(url: string, doFetch: NonNullable<TrysteroTransportOptions['fetch']>) {
  const hit = turnCache.get(url)
  if (hit && Date.now() - hit.at < TURN_CACHE_MS) return hit.servers
  try {
    const res = await doFetch(url)
    if (!res.ok) return undefined
    const data = await res.json()
    const servers = (Array.isArray(data) ? data : []).filter(
      (s): s is TurnServer => !!s && typeof s === 'object' && 'urls' in s
    )
    if (!servers.length) return undefined
    turnCache.set(url, { at: Date.now(), servers })
    return servers
  } catch {
    return undefined
  }
}

/**
 * Transport over Trystero. Pass the `joinRoom` of the strategy you prefer:
 *
 * ```ts
 * import { joinRoom } from 'trystero'            // Nostr (default strategy)
 * import { trysteroTransport } from 'peerodactyl'
 *
 * const transport = trysteroTransport(joinRoom, { appId: 'adventurer-studio' })
 * const room = await host({ transport })
 * ```
 *
 * `appId` must be unique to your app, so rooms of different apps never mix.
 */
export function trysteroTransport<C extends { appId: string }>(
  joinRoom: (config: C, roomId: string) => unknown,
  config: C,
  options: TrysteroTransportOptions = {}
): TransportFactory {
  return async (roomId) => {
    let finalConfig: C = config
    if (options.turnUrl) {
      const doFetch = options.fetch ?? ((u: string) => fetch(u))
      const servers = await loadTurn(options.turnUrl, doFetch)
      if (servers) {
        const existing = (config as { turnConfig?: TurnServer[] }).turnConfig ?? []
        finalConfig = { ...config, turnConfig: [...existing, ...servers] }
      }
    }
    const room = joinRoom(finalConfig, roomId) as TrysteroRoomLike
    const action = room.makeAction(options.action ?? 'pd')
    const { peerId: selfId } = await room.getSelf()

    const peers = new Set<string>()
    const messageCbs = new Set<(message: unknown, from: string) => void>()
    const joinCbs = new Set<(peerId: string) => void>()
    const leaveCbs = new Set<(peerId: string) => void>()
    const pending = new Set<Promise<void>>()
    let left = false

    const offs: Unsub[] = [
      room.onPeerJoin(
        ({ peerId }) => {
          if (peers.has(peerId)) return
          peers.add(peerId)
          for (const cb of [...joinCbs]) cb(peerId)
        },
        { replay: true }
      ),
      room.onPeerLeave(({ peerId }) => {
        if (!peers.delete(peerId)) return
        for (const cb of [...leaveCbs]) cb(peerId)
      }),
      action.onMessage((data, { peerId }) => {
        for (const cb of [...messageCbs]) cb(data, peerId)
      })
    ]

    const transport: Transport = {
      selfId,
      send(message, to) {
        if (left) return
        // A failed send just means that peer is gone. We keep track of sends in
        // flight so leave() can let a final "bye" go out before closing.
        const p = action
          .send(message, to === undefined ? undefined : { target: to })
          .catch(() => {})
          .finally(() => pending.delete(p))
        pending.add(p)
      },
      onMessage(cb) {
        messageCbs.add(cb)
        return () => messageCbs.delete(cb)
      },
      onPeerJoin(cb) {
        joinCbs.add(cb)
        // Peers that connected before this subscription are replayed.
        const already = [...peers]
        queueMicrotask(() => {
          for (const id of already) if (joinCbs.has(cb) && peers.has(id)) cb(id)
        })
        return () => joinCbs.delete(cb)
      },
      onPeerLeave(cb) {
        leaveCbs.add(cb)
        return () => leaveCbs.delete(cb)
      },
      leave() {
        if (left) return
        left = true
        for (const off of offs) off()
        // Let messages already sent (e.g. "bye") reach their peers, then close.
        void Promise.allSettled([...pending]).then(() => room.leave().catch(() => {}))
      }
    }
    return transport
  }
}
