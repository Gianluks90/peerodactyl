/**
 * v2: guests carry a stable session id (`sid`) so a guest that reconnects
 * (new transport, new peer id) is recognised and keeps its seat; ping/pong
 * add a heartbeat in both directions.
 */
export const PROTOCOL_VERSION = 2
const TAG = 'peerodactyl'

export type RejectReason = 'version' | 'full'

type Body =
  | { t: 'hello'; sid: string }
  | {
      t: 'welcome'
      hostId: string
      snapshot: unknown
      /** true when this guest already had a seat (reconnection) */
      resumed: boolean
      /** heartbeat period the guest must use (ms) */
      hb: number
      /** silence after which the host considers a guest away (ms) */
      timeout: number
    }
  | { t: 'reject'; reason: RejectReason }
  | { t: 'intent'; d: unknown }
  | { t: 'event'; d: unknown }
  | { t: 'snapshot'; d: unknown }
  | { t: 'ping'; n: number; ts: number }
  | { t: 'pong'; n: number; ts: number }
  | { t: 'bye'; reason?: 'kicked' }

export type Msg = { p: typeof TAG; v: number } & Body
export type WelcomeMsg = Extract<Msg, { t: 'welcome' }>

export function msg<B extends Body>(body: B): { p: typeof TAG; v: number } & B {
  return { p: TAG, v: PROTOCOL_VERSION, ...body }
}

export function isMsg(m: unknown): m is Msg {
  return (
    typeof m === 'object' &&
    m !== null &&
    (m as { p?: unknown }).p === TAG &&
    typeof (m as { t?: unknown }).t === 'string'
  )
}
