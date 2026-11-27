import { GuestRoom, type JoinOptions } from './guest'
import { HostRoom, type HostOptions } from './host'

/** Open a room as the host (the "server"). */
export function host<I = unknown, E = unknown, S = unknown>(
  opts: HostOptions
): Promise<HostRoom<I, E, S>> {
  return HostRoom.create<I, E, S>(opts)
}

/** Join an existing room as a guest. */
export function join<I = unknown, E = unknown, S = unknown>(
  opts: JoinOptions
): Promise<GuestRoom<I, E, S>> {
  return GuestRoom.join<I, E, S>(opts)
}

export const Peerodactyl = { host, join }

export { HostRoom, GuestRoom }
export type { HostOptions, JoinOptions }
export type { LeaveReason } from './host'
export type { HostLeftReason, GuestState } from './guest'
export { createMemoryNetwork } from './memory'
export { trysteroTransport } from './adapters/trystero'
export type { TrysteroTransportOptions } from './adapters/trystero'
export { broadcastChannelTransport } from './adapters/broadcast-channel'
export type { BroadcastChannelTransportOptions } from './adapters/broadcast-channel'
export type { MemoryNetwork } from './memory'
export type { Transport, TransportFactory, Unsub } from './transport'
export { PeerodactylError } from './errors'
export type { ErrorCode } from './errors'
export { generateCode, generateSessionId, normalizeCode } from './code'
export { defaultScreams } from './logger'
export type { Screams } from './logger'
export { PROTOCOL_VERSION } from './protocol'
export { PeerodactylClient } from './client'
export type { ClientState, ClientStatus, PlayerInfo, PeerodactylClientOptions } from './client'
