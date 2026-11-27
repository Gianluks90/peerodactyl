import { generateSessionId, normalizeCode } from './code'
import { Emitter } from './emitter'
import { PeerodactylError } from './errors'
import { createLogger, type Logger, type Screams } from './logger'
import { isMsg, msg, type WelcomeMsg } from './protocol'
import { unref } from './timers'
import type { Transport, TransportFactory, Unsub } from './transport'

/** Why the host is gone for good: it closed the room, kicked us, or we could not get back in time. */
export type HostLeftReason = 'closed' | 'kicked' | 'lost'
export type GuestState = 'connected' | 'reconnecting' | 'closed'

export interface JoinOptions {
  transport: TransportFactory
  code: string
  /**
   * Your stable id in this room. Generated when omitted. Store it (e.g. in
   * sessionStorage) and pass it again to get your seat back after a page reload.
   */
  sessionId?: string
  /** How long to look for the host before giving up. Default: 10000 ms. */
  timeoutMs?: number
  /** Try to get back into the room by itself when the connection is lost. Default: true. */
  reconnect?: boolean
  /** How long to keep trying before declaring the host lost. Default: 30000 ms. */
  reconnectTimeoutMs?: number
  debug?: boolean
  screams?: Partial<Screams>
}

type GuestEvents<E, S> = {
  event: [event: E]
  /** The host sent the full state: on a push, and again after every reconnection. */
  snapshot: [snapshot: S]
  /** Connection lost, trying to get back. */
  reconnecting: []
  /** Back in the room. `resumed` is false if the host did not remember us (fresh seat: reset your local state from the snapshot). */
  reconnected: [resumed: boolean]
  /** The host is gone for good. The room is closed. */
  hostLeft: [reason: HostLeftReason]
}

interface GuestInit {
  factory: TransportFactory
  transport: Transport
  code: string
  sid: string
  hostId: string
  welcome: WelcomeMsg
  reconnect: boolean
  reconnectTimeoutMs: number
  log: Logger
}

export class GuestRoom<I = unknown, E = unknown, S = unknown> extends Emitter<GuestEvents<E, S>> {
  readonly role = 'guest' as const
  readonly code: string
  /** Stable session id: the id the host sees for you, even after reconnecting. */
  readonly selfId: string
  /** True if the host already knew this session id when we joined (e.g. after a page reload). */
  readonly resumed: boolean

  private readonly factory: TransportFactory
  private readonly log: Logger
  private readonly reconnectEnabled: boolean
  private readonly reconnectTimeoutMs: number

  private transport: Transport
  private _hostId: string
  private _snapshot: S
  private _state: GuestState = 'connected'
  private _latency: number | null = null

  private hbMs: number
  private timeoutMs: number
  private lastHostSeen = Date.now()
  private pingN = 0

  private leaveTimer: ReturnType<typeof setTimeout> | undefined
  private unsubs: Unsub[] = []
  private hbTimer: ReturnType<typeof setInterval> | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private helloTimer: ReturnType<typeof setInterval> | undefined
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined
  private attemptToken = 0

  private readonly onOnline = () => this.nudge()
  private readonly onVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') this.nudge()
  }

  private constructor(init: GuestInit) {
    super()
    this.factory = init.factory
    this.transport = init.transport
    this.code = init.code
    this.selfId = init.sid
    this._hostId = init.hostId
    this._snapshot = init.welcome.snapshot as S
    this.resumed = init.welcome.resumed
    this.reconnectEnabled = init.reconnect
    this.reconnectTimeoutMs = init.reconnectTimeoutMs
    this.log = init.log
    this.hbMs = init.welcome.hb
    this.timeoutMs = init.welcome.timeout

    this.attach(this.transport)
    this.startHeartbeat()
    if (typeof addEventListener === 'function') addEventListener('online', this.onOnline)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility)
    }
  }

  get hostId(): string {
    return this._hostId
  }

  /** The most recent state the host sent. */
  get snapshot(): S {
    return this._snapshot
  }

  get state(): GuestState {
    return this._state
  }

  /** Round-trip time to the host in ms, measured by the heartbeat (null until the first pong). */
  get latency(): number | null {
    return this._latency
  }

  /**
   * Look for the host of `code` and join it. Rejects with a PeerodactylError
   * (`host-not-found`, `room-full`, `version-mismatch`).
   */
  static async join<I = unknown, E = unknown, S = unknown>(
    opts: JoinOptions
  ): Promise<GuestRoom<I, E, S>> {
    const code = normalizeCode(opts.code)
    const sid = opts.sessionId ?? generateSessionId()
    const log = createLogger(opts.debug ?? false, opts.screams)
    const transport = await opts.transport(code)

    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup: Array<() => void> = []

      const fail = (err: PeerodactylError) => {
        if (settled) return
        settled = true
        for (const off of cleanup) off()
        transport.leave()
        log.log('error', err.message)
        reject(err)
      }

      const hello = () => {
        if (!settled) transport.send(msg({ t: 'hello', sid }))
      }

      cleanup.push(
        // Peers appear one at a time: say hello to each newcomer, the host answers.
        transport.onPeerJoin(hello),
        transport.onMessage((m, from) => {
          if (settled || !isMsg(m)) return
          if (m.t === 'welcome') {
            settled = true
            for (const off of cleanup) off()
            const room = new GuestRoom<I, E, S>({
              factory: opts.transport,
              transport,
              code,
              sid,
              hostId: from,
              welcome: m,
              reconnect: opts.reconnect ?? true,
              reconnectTimeoutMs: opts.reconnectTimeoutMs ?? 30_000,
              log
            })
            log.log('guestJoined', `joined room ${code}`)
            resolve(room)
          } else if (m.t === 'reject') {
            fail(
              m.reason === 'full'
                ? new PeerodactylError('room-full', `Room ${code} is full`)
                : new PeerodactylError('version-mismatch', 'Host speaks a different protocol version')
            )
          }
        })
      )

      const retry = setInterval(hello, 1000)
      const timer = setTimeout(
        () => fail(new PeerodactylError('host-not-found', `No host found for room ${code}`)),
        opts.timeoutMs ?? 10_000
      )
      cleanup.push(
        () => clearInterval(retry),
        () => clearTimeout(timer)
      )

      hello()
    })
  }

  /** Ask the host to do something. The host decides what actually happens. */
  sendIntent(intent: I): void {
    if (this._state !== 'connected') return
    this.transport.send(msg({ t: 'intent', d: intent }), this._hostId)
  }

  /** Leave the room for good (the host frees your seat immediately). */
  leave(): void {
    if (this._state === 'closed') return
    this.transport.send(msg({ t: 'bye' }), this._hostId)
    this.shutdown()
  }

  /* ------------------------------------------------------------------ */

  private attach(t: Transport): void {
    this.unsubs.push(
      t.onMessage((m, from) => this.handle(m, from)),
      t.onPeerLeave((id) => {
        // The host's connection dropped without a goodbye: try to get back.
        // A goodbye may still be in flight and overtake this signal, so wait a beat.
        if (id !== this._hostId || this._state !== 'connected') return
        clearTimeout(this.leaveTimer)
        this.leaveTimer = unref(
          setTimeout(() => {
            if (this._state === 'connected') this.startReconnect()
          }, 150)
        )
      })
    )
  }

  private detach(): void {
    for (const off of this.unsubs) off()
    this.unsubs = []
  }

  private handle(m: unknown, from: string): void {
    if (this._state === 'closed' || !isMsg(m)) return

    if (m.t === 'welcome') {
      this.onWelcome(m, from)
      return
    }
    // A goodbye is final even if the "peer left" signal overtook it and we already
    // started reconnecting.
    if (m.t === 'bye' && from === this._hostId) {
      this.hostGone(m.reason === 'kicked' ? 'kicked' : 'closed')
      return
    }
    // While reconnecting only a welcome matters; otherwise only the host may talk to us.
    if (this._state !== 'connected' || from !== this._hostId) return

    this.lastHostSeen = Date.now()
    switch (m.t) {
      case 'event':
        this.fire('event', m.d as E)
        return
      case 'snapshot':
        this._snapshot = m.d as S
        this.fire('snapshot', this._snapshot)
        return
      case 'pong':
        this._latency = Math.max(0, Date.now() - m.ts)
        return
      case 'bye':
        this.hostGone(m.reason === 'kicked' ? 'kicked' : 'closed')
        return
      default:
        return
    }
  }

  private onWelcome(m: WelcomeMsg, from: string): void {
    if (this._state === 'reconnecting') {
      this._hostId = from
      this.applyWelcome(m)
      this.stopReconnectTimers()
      this._state = 'connected'
      this.log.log('reconnected', `back in room ${this.code}`)
      this.fire('snapshot', this._snapshot)
      this.fire('reconnected', m.resumed)
    } else if (this._state === 'connected' && from === this._hostId && m.resumed) {
      // The host had marked us away but our connection survived: it re-synced us.
      this.applyWelcome(m)
      this.fire('snapshot', this._snapshot)
    }
  }

  private applyWelcome(m: WelcomeMsg): void {
    this.lastHostSeen = Date.now()
    this._snapshot = m.snapshot as S
    if (m.hb !== this.hbMs || m.timeout !== this.timeoutMs) {
      this.hbMs = m.hb
      this.timeoutMs = m.timeout
      this.startHeartbeat()
    }
  }

  /* ----------------------------- heartbeat ---------------------------- */

  private startHeartbeat(): void {
    clearInterval(this.hbTimer)
    this.hbTimer = unref(setInterval(() => this.tick(), this.hbMs))
  }

  /** Watchdog + ping. Also called when the tab wakes up or the network returns. */
  private tick(): void {
    if (this._state !== 'connected') return
    if (Date.now() - this.lastHostSeen > this.timeoutMs) {
      this.startReconnect()
      return
    }
    this.transport.send(msg({ t: 'ping', n: ++this.pingN, ts: Date.now() }), this._hostId)
  }

  /** Something suggests the connection state changed (tab visible, network back): check now. */
  private nudge(): void {
    if (this._state === 'connected') this.tick()
    else if (this._state === 'reconnecting') {
      this.stopAttemptTimers()
      void this.attempt(0)
    }
  }

  /* --------------------------- reconnection --------------------------- */

  private startReconnect(): void {
    if (this._state !== 'connected') return
    if (!this.reconnectEnabled) {
      this.hostGone('lost')
      return
    }
    this._state = 'reconnecting'
    this.log.log('reconnecting', `lost the host, trying to get back into ${this.code}`)
    this.deadlineTimer = unref(setTimeout(() => this.hostGone('lost'), this.reconnectTimeoutMs))
    this.fire('reconnecting')
    void this.attempt(0)
  }

  private async attempt(n: number): Promise<void> {
    if (this._state !== 'reconnecting') return
    const token = ++this.attemptToken
    this.stopAttemptTimers()

    // The old connection may be dead or frozen: start from a fresh transport.
    this.detach()
    this.transport.leave()

    let t: Transport
    try {
      t = await this.factory(this.code)
    } catch (err) {
      this.log.log('error', `reconnect attempt failed: ${String(err)}`)
      if (token === this.attemptToken && this._state === 'reconnecting') this.scheduleRetry(n)
      return
    }
    if (this._state !== 'reconnecting' || token !== this.attemptToken) {
      t.leave()
      return
    }

    this.transport = t
    this.attach(t)
    const hello = () => {
      if (this._state === 'reconnecting' && this.transport === t) {
        t.send(msg({ t: 'hello', sid: this.selfId }))
      }
    }
    this.unsubs.push(t.onPeerJoin(hello))
    hello()
    this.helloTimer = unref(setInterval(hello, 1000))
    this.scheduleRetry(n)
  }

  private scheduleRetry(n: number): void {
    const wait = Math.min(4000 + n * 2000, 10_000)
    this.retryTimer = unref(setTimeout(() => void this.attempt(n + 1), wait))
  }

  private stopAttemptTimers(): void {
    clearTimeout(this.retryTimer)
    clearInterval(this.helloTimer)
    this.retryTimer = undefined
    this.helloTimer = undefined
  }

  private stopReconnectTimers(): void {
    this.stopAttemptTimers()
    clearTimeout(this.deadlineTimer)
    this.deadlineTimer = undefined
  }

  /* ------------------------------ teardown ---------------------------- */

  private hostGone(reason: HostLeftReason): void {
    if (this._state === 'closed') return
    this.log.log('hostLeft', `host ${this._hostId.slice(0, 6)} left (${reason})`)
    this.fire('hostLeft', reason)
    this.shutdown()
  }

  private shutdown(): void {
    this._state = 'closed'
    clearTimeout(this.leaveTimer)
    clearInterval(this.hbTimer)
    this.stopReconnectTimers()
    this.attemptToken++
    if (typeof removeEventListener === 'function') removeEventListener('online', this.onOnline)
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility)
    }
    this.detach()
    this.clearListeners()
    this.transport.leave()
  }
}
