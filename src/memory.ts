import type { Transport, TransportFactory, Unsub } from './transport'

type MessageCb = (message: unknown, from: string) => void
type PeerCb = (peerId: string) => void

interface MemPeer {
  id: string
  /** Peers this peer has already been told about (used to replay joins). */
  known: Set<string>
  messageCbs: Set<MessageCb>
  joinCbs: Set<PeerCb>
  leaveCbs: Set<PeerCb>
}

export interface MemoryNetwork {
  /** Pass this as `transport` to host()/join(). Every call is one "player". */
  factory: TransportFactory
  /** Number of peers currently in a room (handy in tests). */
  size(roomId: string): number
  /**
   * Simulate a frozen connection: messages to and from this peer are silently
   * dropped and nobody is notified (like a phone that lost signal).
   */
  partition(peerId: string): void
  /** Undo `partition()`. */
  heal(peerId: string): void
  /**
   * Simulate a peer that vanished without saying goodbye (tab killed): it
   * leaves the room and the others get a peer-leave notification.
   */
  kill(peerId: string): void
}

/**
 * In-memory transport: lets you test whole host/guest flows with several
 * "players" in the same process, no browser, no WebRTC.
 *
 * Delivery is asynchronous and messages are structuredClone()d, so code that
 * accidentally relies on shared references or non-serialisable data fails here
 * exactly like it would over a real data channel.
 */
export function createMemoryNetwork(): MemoryNetwork {
  const rooms = new Map<string, Map<string, MemPeer>>()
  const transports = new Map<string, Transport>()
  const partitioned = new Set<string>()
  let counter = 0

  const later = (fn: () => void) => queueMicrotask(fn)

  const factory: TransportFactory = (roomId) => {
    let room = rooms.get(roomId)
    if (!room) {
      room = new Map()
      rooms.set(roomId, room)
    }
    const members = room

    const self: MemPeer = {
      id: `mem-${++counter}`,
      known: new Set(),
      messageCbs: new Set(),
      joinCbs: new Set(),
      leaveCbs: new Set()
    }
    let left = false

    // Announce both ways, asynchronously (same as real transports).
    const existing = [...members.values()]
    members.set(self.id, self)
    later(() => {
      for (const other of existing) {
        if (left || !members.has(other.id)) continue
        self.known.add(other.id)
        for (const cb of [...self.joinCbs]) cb(other.id)
        other.known.add(self.id)
        for (const cb of [...other.joinCbs]) cb(self.id)
      }
    })

    const deliver = (to: MemPeer, message: unknown) => {
      const copy = structuredClone(message)
      later(() => {
        // Peer may have left between send and delivery.
        if (!members.has(to.id)) return
        // A partitioned peer neither sends nor receives.
        if (partitioned.has(self.id) || partitioned.has(to.id)) return
        for (const cb of [...to.messageCbs]) cb(copy, self.id)
      })
    }

    const transport: Transport = {
      selfId: self.id,
      send(message, to) {
        if (left) return
        if (to !== undefined) {
          const target = members.get(to)
          if (target) deliver(target, message)
          return
        }
        for (const other of members.values()) {
          if (other.id !== self.id) deliver(other, message)
        }
      },
      onMessage(cb): Unsub {
        self.messageCbs.add(cb)
        return () => self.messageCbs.delete(cb)
      },
      onPeerJoin(cb): Unsub {
        self.joinCbs.add(cb)
        // Replay peers that were already announced before this subscription.
        const already = [...self.known]
        later(() => {
          for (const id of already) {
            if (self.joinCbs.has(cb) && self.known.has(id)) cb(id)
          }
        })
        return () => self.joinCbs.delete(cb)
      },
      onPeerLeave(cb): Unsub {
        self.leaveCbs.add(cb)
        return () => self.leaveCbs.delete(cb)
      },
      leave() {
        if (left) return
        left = true
        transports.delete(self.id)
        partitioned.delete(self.id)
        members.delete(self.id)
        if (members.size === 0) rooms.delete(roomId)
        later(() => {
          for (const other of members.values()) {
            other.known.delete(self.id)
            for (const cb of [...other.leaveCbs]) cb(self.id)
          }
        })
      }
    }
    transports.set(self.id, transport)
    return transport
  }

  return {
    factory,
    size: (roomId) => rooms.get(roomId)?.size ?? 0,
    partition: (peerId) => void partitioned.add(peerId),
    heal: (peerId) => void partitioned.delete(peerId),
    kill: (peerId) => transports.get(peerId)?.leave()
  }
}
