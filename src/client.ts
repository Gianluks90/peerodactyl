import { Emitter } from './emitter'
import { PeerodactylError } from './errors'
import { GuestRoom, type HostLeftReason } from './guest'
import { HostRoom, type LeaveReason } from './host'
import type { Screams } from './logger'
import type { TransportFactory, Unsub } from './transport'

export type ClientStatus = 'idle' | 'connecting' | 'hosting' | 'connected' | 'reconnecting'

export interface PlayerInfo {
  /** Stable id: the same across reconnections. */
  id: string
  isHost: boolean
  isSelf: boolean
  /** Connection lost, seat kept for a while. */
  away: boolean
}

/** Everything a UI needs to render, as one immutable object (a new one on every change). */
export interface ClientState<S = unknown> {
  status: ClientStatus
  role: 'host' | 'guest' | null
  code: string | null
  /** Your stable id in the room. */
  selfId: string | null
  hostId: string | null
  /** Host side: you and every guest, away ones included. Guest side: empty (the app decides what to share). */
  players: readonly PlayerInfo[]
  /** Guest side: round-trip time to the host in ms. */
  latency: number | null
  /** Guest side: the last full state received from the host. */
  snapshot: S | null
  /** True when this seat was recovered after a reload or a reconnection. */
  resumed: boolean
  /** Why the last room ended (guest side), or null while connected / never connected. */
  endedReason: HostLeftReason | null
}

export interface PeerodactylClientOptions {
  transport: TransportFactory
  /** Host: maximum number of guests (host excluded). Default: unlimited. */
  maxGuests?: number
  heartbeatMs?: number
  timeoutMs?: number
  graceMs?: number
  /** Guest: try to get back in by itself after a connection loss. Default: true. */
  reconnect?: boolean
  reconnectTimeoutMs?: number
  /** Guest: how long to look for the host. Default: 10000 ms. */
  joinTimeoutMs?: number
  /**
   * Remember the room in `sessionStorage` under this key so `rejoin()` can bring the guest
   * back after a page reload. `false` turns it off. Default: 'peerodactyl-session'.
   */
  storageKey?: string | false
  debug?: boolean
  screams?: Partial<Screams>
}

type ClientEvents<I, E, S> = {
  /** Host side: a guest (or you, via `sendIntent`) asked for something. Validate it, then `broadcast`. */
  intent: [intent: I, from: string]
  /** An event from the host. On the host it also fires for its own `broadcast`, so one handler serves everyone. */
  event: [event: E]
  /** Guest side: the full state from the host. */
  snapshot: [snapshot: S]
  guestJoin: [id: string]
  guestAway: [id: string]
  guestBack: [id: string]
  guestLeave: [id: string, reason: LeaveReason]
  /** Guest side: connection lost, trying to get back in. */
  reconnecting: []
  reconnected: [resumed: boolean]
  /** Guest side: the room is over (host closed it, kicked us, or was lost). */
  ended: [reason: HostLeftReason]
}

const IDLE = <S>(): ClientState<S> => ({
  status: 'idle',
  role: null,
  code: null,
  selfId: null,
  hostId: null,
  players: [],
  latency: null,
  snapshot: null,
  resumed: false,
  endedReason: null
})

/**
 * The one object an app needs: create it once, then `hostRoom()` or `joinRoom(code)`.
 *
 * It wraps `host()` / `join()` and gives host and guest the same shape, so app code does not
 * care which role it plays: call `sendIntent`, listen to `intent` (host) and `event` (everyone).
 * Rendering is driven by `state` + `subscribe()`, which maps straight onto signals,
 * `useSyncExternalStore`, Svelte stores, etc.
 */
export class PeerodactylClient<I = unknown, E = unknown, S = unknown> extends Emitter<
  ClientEvents<I, E, S>
> {
  private _state: ClientState<S> = IDLE<S>()
  private readonly subscribers = new Set<(state: ClientState<S>) => void>()
  private room: HostRoom<I, E, S> | GuestRoom<I, E, S> | null = null
  private roomUnsubs: Unsub[] = []
  private snapshotProvider: (() => S) | undefined
  private latencyTimer: ReturnType<typeof setInterval> | undefined
  /** Bumped on every leave/start, so late results of an abandoned attempt are ignored. */
  private epoch = 0

  constructor(private readonly opts: PeerodactylClientOptions) {
    super()
  }

  /* ------------------------------ state ------------------------------ */

  get state(): ClientState<S> {
    return this._state
  }

  /** Listen to every state change. Returns the unsubscribe function. */
  subscribe(listener: (state: ClientState<S>) => void): Unsub {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  get isHost(): boolean {
    return this._state.role === 'host'
  }

  private set(patch: Partial<ClientState<S>>): void {
    this._state = { ...this._state, ...patch }
    for (const cb of [...this.subscribers]) {
      try {
        cb(this._state)
      } catch (err) {
        console.error('[peerodactyl] subscriber threw', err)
      }
    }
  }

  /* ------------------------------ rooms ------------------------------ */

  /** Open a room as the host. Resolves with the room code. */
  async hostRoom(options: { code?: string } = {}): Promise<string> {
    this.leave()
    const epoch = ++this.epoch
    this.set({ ...IDLE<S>(), status: 'connecting' })
    try {
      const room = await HostRoom.create<I, E, S>({
        transport: this.opts.transport,
        ...(options.code !== undefined ? { code: options.code } : {}),
        ...pick(this.opts, ['maxGuests', 'heartbeatMs', 'timeoutMs', 'graceMs', 'debug', 'screams'])
      })
      if (epoch !== this.epoch) {
        room.close()
        throw new PeerodactylError('transport', 'Room opening was cancelled')
      }
      this.room = room
      if (this.snapshotProvider) room.setSnapshot(this.snapshotProvider)
      this.wireHost(room)
      this.set({
        status: 'hosting',
        role: 'host',
        code: room.code,
        selfId: room.selfId,
        hostId: room.selfId,
        players: this.hostPlayers(room)
      })
      return room.code
    } catch (err) {
      if (epoch === this.epoch) this.set(IDLE<S>())
      throw err
    }
  }

  /**
   * Join a room as a guest. Pass `sessionId` to get a previous seat back (see `rejoin()`).
   * Rejects with a `PeerodactylError` (`host-not-found`, `room-full`, `version-mismatch`).
   */
  async joinRoom(code: string, options: { sessionId?: string } = {}): Promise<void> {
    this.leave()
    const epoch = ++this.epoch
    this.set({ ...IDLE<S>(), status: 'connecting' })
    try {
      const room = await GuestRoom.join<I, E, S>({
        transport: this.opts.transport,
        code,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(this.opts.joinTimeoutMs !== undefined ? { timeoutMs: this.opts.joinTimeoutMs } : {}),
        ...pick(this.opts, ['reconnect', 'reconnectTimeoutMs', 'debug', 'screams'])
      })
      if (epoch !== this.epoch) {
        room.leave()
        throw new PeerodactylError('transport', 'Joining was cancelled')
      }
      this.room = room
      this.wireGuest(room)
      this.saveSession(room.code, room.selfId)
      this.set({
        status: 'connected',
        role: 'guest',
        code: room.code,
        selfId: room.selfId,
        hostId: room.hostId,
        snapshot: room.snapshot,
        resumed: room.resumed,
        latency: room.latency
      })
    } catch (err) {
      if (epoch === this.epoch) this.set(IDLE<S>())
      throw err
    }
  }

  /** The room this tab was in before a reload, if it can still be rejoined. */
  get savedSession(): { code: string; sessionId: string } | null {
    const key = this.storageKey()
    if (!key) return null
    try {
      const raw = sessionStorage.getItem(key)
      const v = raw ? (JSON.parse(raw) as { code?: string; sid?: string }) : null
      return v?.code && v.sid ? { code: v.code, sessionId: v.sid } : null
    } catch {
      return null
    }
  }

  /** Try to get the previous seat back (after a reload). Resolves false if there is nothing to rejoin. */
  async rejoin(): Promise<boolean> {
    const saved = this.savedSession
    if (!saved) return false
    try {
      await this.joinRoom(saved.code, { sessionId: saved.sessionId })
      return true
    } catch (err) {
      this.clearSession()
      if (err instanceof PeerodactylError && err.code === 'host-not-found') return false
      throw err
    }
  }

  /** Leave on purpose: a guest frees its seat at once, a host closes the room. Safe to call anytime. */
  leave(): void {
    this.epoch++
    const room = this.room
    this.room = null
    this.detach()
    if (!room) {
      if (this._state.status !== 'idle') this.set(IDLE<S>())
      return
    }
    this.clearSession()
    if (room.role === 'host') room.close()
    else room.leave()
    this.set(IDLE<S>())
  }

  /* --------------------------- talking ------------------------------- */

  /**
   * Ask the host to do something. A guest sends it over the network; the host delivers it
   * to its own `intent` handler (as `from === selfId`), so the host plays by the same rules.
   */
  sendIntent(intent: I): void {
    const room = this.room
    if (!room) return
    if (room.role === 'host') this.fire('intent', intent, room.selfId)
    else room.sendIntent(intent)
  }

  /** Host: send an event to every guest (and to your own `event` handler). */
  broadcast(event: E): void {
    const room = this.hostOrNull()
    if (!room) return
    room.broadcast(event)
    this.fire('event', event)
  }

  /** Host: send an event to a single player. Sending to yourself fires your own `event` handler. */
  sendTo(id: string, event: E): void {
    const room = this.hostOrNull()
    if (!room) return
    if (id === room.selfId) this.fire('event', event)
    else room.sendTo(id, event)
  }

  /** Host: how to build the full state. It is sent on join and after every reconnection. */
  setSnapshot(provider: () => S): void {
    this.snapshotProvider = provider
    this.hostOrNull()?.setSnapshot(provider)
  }

  /** Host: push the full state to every guest now. */
  broadcastSnapshot(): void {
    this.hostOrNull()?.broadcastSnapshot()
  }

  /** Host: remove a guest. */
  kick(id: string): void {
    this.hostOrNull()?.kick(id)
  }

  /* ------------------------------ wiring ----------------------------- */

  private wireHost(room: HostRoom<I, E, S>): void {
    const refresh = () => {
      if (this.room === room) this.set({ players: this.hostPlayers(room) })
    }
    this.roomUnsubs.push(
      room.on('intent', (intent, from) => this.fire('intent', intent, from)),
      room.on('guestJoin', (id) => {
        refresh()
        this.fire('guestJoin', id)
      }),
      room.on('guestAway', (id) => {
        refresh()
        this.fire('guestAway', id)
      }),
      room.on('guestBack', (id) => {
        refresh()
        this.fire('guestBack', id)
      }),
      room.on('guestLeave', (id, reason) => {
        refresh()
        this.fire('guestLeave', id, reason)
      })
    )
  }

  private wireGuest(room: GuestRoom<I, E, S>): void {
    this.roomUnsubs.push(
      room.on('event', (e) => this.fire('event', e)),
      room.on('snapshot', (s) => {
        this.set({ snapshot: s })
        this.fire('snapshot', s)
      }),
      room.on('reconnecting', () => {
        this.set({ status: 'reconnecting' })
        this.fire('reconnecting')
      }),
      room.on('reconnected', (resumed) => {
        this.set({ status: 'connected', resumed, hostId: room.hostId })
        this.fire('reconnected', resumed)
      }),
      room.on('hostLeft', (reason) => {
        this.room = null
        this.detach()
        this.clearSession()
        this.set({ ...IDLE<S>(), endedReason: reason })
        this.fire('ended', reason)
      })
    )
    // Latency changes constantly: sample it instead of re-rendering on every pong.
    this.latencyTimer = setInterval(() => {
      if (this.room === room && room.latency !== this._state.latency) {
        this.set({ latency: room.latency })
      }
    }, 2000)
    ;(this.latencyTimer as { unref?: () => void }).unref?.()
  }

  private detach(): void {
    for (const off of this.roomUnsubs.splice(0)) off()
    clearInterval(this.latencyTimer)
    this.latencyTimer = undefined
  }

  private hostOrNull(): HostRoom<I, E, S> | null {
    return this.room?.role === 'host' ? this.room : null
  }

  private hostPlayers(room: HostRoom<I, E, S>): PlayerInfo[] {
    const guest = (id: string, away: boolean): PlayerInfo => ({
      id,
      isHost: false,
      isSelf: false,
      away
    })
    return [
      { id: room.selfId, isHost: true, isSelf: true, away: false },
      ...room.guests.map((id) => guest(id, false)),
      ...room.awayGuests.map((id) => guest(id, true))
    ]
  }

  /* ---------------------------- persistence --------------------------- */

  private storageKey(): string | null {
    const k = this.opts.storageKey
    return k === false ? null : (k ?? 'peerodactyl-session')
  }

  private saveSession(code: string, sid: string): void {
    const key = this.storageKey()
    if (!key) return
    try {
      sessionStorage.setItem(key, JSON.stringify({ code, sid }))
    } catch {
      // Private mode or no DOM: rejoin() just will not be available.
    }
  }

  private clearSession(): void {
    const key = this.storageKey()
    if (!key) return
    try {
      sessionStorage.removeItem(key)
    } catch {
      // ignore
    }
  }
}

function pick<T extends object, K extends keyof T>(obj: T, keys: K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {}
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k]
  return out
}
