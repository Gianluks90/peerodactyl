export type Unsub = () => void

/**
 * Minimal contract a transport must fulfil. Everything above it (host, guest,
 * protocol) only talks to this interface, so Trystero, PeerJS, a WebSocket
 * relay or the in-memory transport used by tests are all interchangeable.
 *
 * Messages must be structured-clone friendly (plain JSON-like data).
 */
export interface Transport {
  /** Unique id of this peer inside the room. */
  readonly selfId: string
  /** Send to one peer, or broadcast to everyone in the room when `to` is omitted. */
  send(message: unknown, to?: string): void
  onMessage(cb: (message: unknown, from: string) => void): Unsub
  /**
   * Called for every peer that joins. Peers that were already present when
   * you subscribe are reported too (asynchronously), so it is safe to
   * subscribe a moment after the transport was created.
   */
  onPeerJoin(cb: (peerId: string) => void): Unsub
  onPeerLeave(cb: (peerId: string) => void): Unsub
  /**
   * Leave the room and release resources. Must be idempotent. Messages sent
   * just before leave() (like a final "bye") should still be delivered, best effort.
   */
  leave(): void
}

/**
 * Joins the room identified by `roomId` and returns a ready transport.
 * May be async: real transports usually need a moment (e.g. to learn their id).
 */
export type TransportFactory = (roomId: string) => Transport | Promise<Transport>
