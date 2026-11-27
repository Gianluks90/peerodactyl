import type { Transport, TransportFactory } from '../transport'

type Wire =
  | { k: 'hi'; id: string }
  | { k: 'here'; id: string; to: string }
  | { k: 'bye'; id: string }
  | { k: 'msg'; from: string; to?: string; d: unknown }

export interface BroadcastChannelTransportOptions {
  /** Prefix for the channel name, to keep apps on the same origin apart. */
  prefix?: string
}

function randomId(): string {
  const bytes = new Uint8Array(6)
  globalThis.crypto.getRandomValues(bytes)
  return 'bc-' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Transport over the browser's BroadcastChannel: every tab of the same browser
 * and origin can talk, with no network and no signaling at all.
 *
 * Meant for development, demos and tests ("open two tabs"). It cannot reach
 * other computers. A tab that crashes (instead of closing) is not noticed.
 */
export function broadcastChannelTransport(
  options: BroadcastChannelTransportOptions = {}
): TransportFactory {
  const prefix = options.prefix ?? 'peerodactyl'

  return (roomId) => {
    const selfId = randomId()
    const channel = new BroadcastChannel(`${prefix}:${roomId}`)
    const peers = new Set<string>()
    const messageCbs = new Set<(message: unknown, from: string) => void>()
    const joinCbs = new Set<(peerId: string) => void>()
    const leaveCbs = new Set<(peerId: string) => void>()
    let left = false

    const post = (w: Wire) => channel.postMessage(w)

    const addPeer = (id: string) => {
      if (id === selfId || peers.has(id)) return
      peers.add(id)
      for (const cb of [...joinCbs]) cb(id)
    }

    const removePeer = (id: string) => {
      if (!peers.delete(id)) return
      for (const cb of [...leaveCbs]) cb(id)
    }

    channel.onmessage = (ev: MessageEvent<Wire>) => {
      const w = ev.data
      if (!w || typeof w !== 'object') return
      switch (w.k) {
        case 'hi':
          addPeer(w.id)
          post({ k: 'here', id: selfId, to: w.id })
          return
        case 'here':
          if (w.to === selfId) addPeer(w.id)
          return
        case 'bye':
          removePeer(w.id)
          return
        case 'msg':
          if (w.to === undefined || w.to === selfId) {
            for (const cb of [...messageCbs]) cb(w.d, w.from)
          }
          return
      }
    }

    const bye = () => {
      if (!left) post({ k: 'bye', id: selfId })
    }
    // Closing a tab should look like a clean leave.
    const hasWindow = typeof addEventListener === 'function'
    if (hasWindow) addEventListener('pagehide', bye)

    post({ k: 'hi', id: selfId })

    const transport: Transport = {
      selfId,
      send(message, to) {
        if (left) return
        post({ k: 'msg', from: selfId, to, d: message })
      },
      onMessage(cb) {
        messageCbs.add(cb)
        return () => messageCbs.delete(cb)
      },
      onPeerJoin(cb) {
        joinCbs.add(cb)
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
        bye()
        left = true
        if (hasWindow) removeEventListener('pagehide', bye)
        channel.close()
      }
    }
    return transport
  }
}
