import { generateCode, normalizeCode } from './code'
import { Emitter } from './emitter'
import { createLogger, type Logger, type Screams } from './logger'
import { isMsg, msg, PROTOCOL_VERSION } from './protocol'
import { unref } from './timers'
import type { Transport, TransportFactory } from './transport'

/** Why a guest left for good. */
export type LeaveReason = 'bye' | 'timeout' | 'kicked'

export interface HostOptions {
  transport: TransportFactory
  /** Room code. Generated for you when omitted. */
  code?: string
  /** Maximum number of guests (host excluded). Away guests keep their seat. Default: unlimited. */
  maxGuests?: number
  /** How often guests ping the host, in ms. Default: 5000. */
  heartbeatMs?: number
  /** Silence after which a guest is considered away, in ms. Default: 3 × heartbeatMs. */
  timeoutMs?: number
  /** How long an away guest keeps its seat before leaving for good, in ms. Default: 60000. */
  graceMs?: number
  /** Log connection events to the console (with the screams). Default: false. */
  debug?: boolean
  screams?: Partial<Screams>
}

type HostEvents<I> = {
  /** A new guest took a seat. `id` is stable across reconnections. */
  guestJoin: [id: string]
  /** The connection to this guest was lost; its seat is kept for `graceMs`. */
  guestAway: [id: string]
  /** An away guest is back (same id, same seat). It gets a fresh snapshot. */
  guestBack: [id: string]
  /** The guest is gone for good. */
  guestLeave: [id: string, reason: LeaveReason]
  intent: [intent: I, from: string]
}

interface Member {
  /** Stable session id chosen by the guest. This is the id apps see. */
  id: string
  /** Current transport peer id; changes when the guest reconnects. */
  peerId: string
  lastSeen: number
  away: boolean
  graceTimer: ReturnType<typeof setTimeout> | undefined
}

/**
 * The authoritative side of a room: guests send *intents*, the host decides
 * what happens and broadcasts *events*. Peerodactyl does not know your game
 * rules, it only moves messages between the host and the guests, and keeps
 * track of who is connected.
 *
 * Guests are identified by a stable session id, not by their transport peer
 * id, so a guest that reconnects (new tab, new network, phone woke up) gets
 * its seat back.
 */
export class HostRoom<I = unknown, E = unknown, S = unknown> extends Emitter<HostEvents<I>> {
  readonly role = 'host' as const
  readonly code: string
  readonly selfId: string

  private readonly transport: Transport
  private readonly members = new Map<string, Member>()
  private readonly byPeer = new Map<string, string>()
  private readonly maxGuests: number
  private readonly heartbeatMs: number
  private readonly timeoutMs: number
  private readonly graceMs: number
  private readonly log: Logger
  private snapshotProvider: (() => S) | undefined
  private closed = false
  private readonly unsubs: Array<() => void> = []
  private readonly sweeper: ReturnType<typeof setInterval>

  private constructor(opts: HostOptions, code: string, transport: Transport) {
    super()
    this.code = code
    this.transport = transport
    this.maxGuests = opts.maxGuests ?? Infinity
    this.heartbeatMs = opts.heartbeatMs ?? 5000
    this.timeoutMs = opts.timeoutMs ?? this.heartbeatMs * 3
    this.graceMs = opts.graceMs ?? 60_000
    this.log = createLogger(opts.debug ?? false, opts.screams)
    this.selfId = transport.selfId

    this.unsubs.push(
      this.transport.onMessage((m, from) => this.handle(m, from)),
      this.transport.onPeerLeave((peerId) => this.onPeerLeave(peerId))
    )
    this.sweeper = unref(
      setInterval(() => this.sweep(), Math.max(100, Math.floor(this.heartbeatMs / 2)))
    )
    this.log.log('hostStarted', `host connects, room ${this.code}`)
  }

  static async create<I = unknown, E = unknown, S = unknown>(
    opts: HostOptions
  ): Promise<HostRoom<I, E, S>> {
    const code = opts.code ? normalizeCode(opts.code) : generateCode()
    const transport = await opts.transport(code)
    return new HostRoom<I, E, S>(opts, code, transport)
  }

  /** Ids of the guests that are connected right now. */
  get guests(): readonly string[] {
    return [...this.members.values()].filter((m) => !m.away).map((m) => m.id)
  }

  /** Ids of the guests that lost their connection but still hold a seat. */
  get awayGuests(): readonly string[] {
    return [...this.members.values()].filter((m) => m.away).map((m) => m.id)
  }

  isAway(id: string): boolean {
    return this.members.get(id)?.away ?? false
  }

  /**
   * Tells peerodactyl how to describe the current game state. It is sent to
   * every guest as soon as they join or come back (and on `broadcastSnapshot()`).
   */
  setSnapshot(provider: () => S): void {
    this.snapshotProvider = provider
  }

  /** Send an event to every connected guest. Away guests miss it: they get a fresh snapshot when they return. */
  broadcast(event: E): void {
    if (this.closed) return
    for (const m of this.members.values()) {
      if (!m.away) this.transport.send(msg({ t: 'event', d: event }), m.peerId)
    }
  }

  /** Send an event to a single guest (ignored while that guest is away). */
  sendTo(id: string, event: E): void {
    const m = this.members.get(id)
    if (this.closed || !m || m.away) return
    this.transport.send(msg({ t: 'event', d: event }), m.peerId)
  }

  /** Push the full current state to every connected guest. */
  broadcastSnapshot(): void {
    if (this.closed || !this.snapshotProvider) return
    const snapshot = this.snapshotProvider()
    for (const m of this.members.values()) {
      if (!m.away) this.transport.send(msg({ t: 'snapshot', d: snapshot }), m.peerId)
    }
  }

  /** Remove a guest from the room for good. */
  kick(id: string): void {
    const m = this.members.get(id)
    if (!m) return
    this.transport.send(msg({ t: 'bye', reason: 'kicked' }), m.peerId)
    this.remove(id, 'kicked')
  }

  close(): void {
    if (this.closed) return
    this.transport.send(msg({ t: 'bye' }))
    this.closed = true
    clearInterval(this.sweeper)
    for (const m of this.members.values()) clearTimeout(m.graceTimer)
    for (const off of this.unsubs) off()
    this.members.clear()
    this.byPeer.clear()
    this.clearListeners()
    this.transport.leave()
  }

  /* ------------------------------------------------------------------ */

  private handle(m: unknown, from: string): void {
    if (this.closed || !isMsg(m)) return

    if (m.t === 'hello') {
      this.onHello(m.v, m.sid, from)
      return
    }

    const id = this.byPeer.get(from)
    const member = id !== undefined ? this.members.get(id) : undefined
    // Only the peer that currently owns a seat may talk to us.
    if (!member || member.peerId !== from) return

    // A goodbye is final, even from a guest that was away.
    if (m.t === 'bye') {
      this.remove(member.id, 'bye')
      return
    }

    member.lastSeen = Date.now()
    // Any sign of life from an away guest on its (still valid) connection brings it back.
    if (member.away) this.rebind(member, from)

    switch (m.t) {
      case 'ping':
        this.transport.send(msg({ t: 'pong', n: m.n, ts: m.ts }), from)
        return
      case 'intent':
        this.fire('intent', m.d as I, member.id)
        return
      default:
        return
    }
  }

  private onHello(version: number, sid: unknown, from: string): void {
    if (version !== PROTOCOL_VERSION) {
      this.transport.send(msg({ t: 'reject', reason: 'version' }), from)
      return
    }
    if (typeof sid !== 'string' || sid.length === 0) return

    const existing = this.members.get(sid)
    if (existing) {
      // Same session id again: reconnection (or a retried hello).
      existing.lastSeen = Date.now()
      this.rebind(existing, from)
      return
    }

    if (this.members.size >= this.maxGuests) {
      this.transport.send(msg({ t: 'reject', reason: 'full' }), from)
      return
    }

    const member: Member = {
      id: sid,
      peerId: from,
      lastSeen: Date.now(),
      away: false,
      graceTimer: undefined
    }
    this.members.set(sid, member)
    this.byPeer.set(from, sid)
    this.welcome(member, false)
    this.log.log('guestJoined', `guest ${shortId(sid)} joins`)
    this.fire('guestJoin', sid)
  }

  /** Point an existing seat at `peerId` and (re)send the welcome with a fresh snapshot. */
  private rebind(member: Member, peerId: string): void {
    const peerChanged = member.peerId !== peerId
    const wasAway = member.away

    if (peerChanged) {
      this.byPeer.delete(member.peerId)
      member.peerId = peerId
      this.byPeer.set(peerId, member.id)
    }
    if (wasAway) {
      member.away = false
      clearTimeout(member.graceTimer)
      member.graceTimer = undefined
      this.log.log('guestBack', `guest ${shortId(member.id)} is back`)
    }

    // `resumed` tells the guest this is a comeback, not a plain retry of its first hello.
    this.welcome(member, peerChanged || wasAway)
    if (wasAway) this.fire('guestBack', member.id)
  }

  private welcome(member: Member, resumed: boolean): void {
    const snapshot = this.snapshotProvider ? this.snapshotProvider() : null
    this.transport.send(
      msg({
        t: 'welcome',
        hostId: this.selfId,
        snapshot,
        resumed,
        hb: this.heartbeatMs,
        timeout: this.timeoutMs
      }),
      member.peerId
    )
  }

  private onPeerLeave(peerId: string): void {
    const id = this.byPeer.get(peerId)
    const member = id !== undefined ? this.members.get(id) : undefined
    // The connection dropped without a goodbye: keep the seat, mark it away.
    if (member && member.peerId === peerId && !member.away) this.markAway(member)
  }

  private sweep(): void {
    if (this.closed) return
    const now = Date.now()
    for (const m of [...this.members.values()]) {
      if (!m.away && now - m.lastSeen > this.timeoutMs) this.markAway(m)
    }
  }

  private markAway(member: Member): void {
    member.away = true
    member.graceTimer = unref(setTimeout(() => this.remove(member.id, 'timeout'), this.graceMs))
    this.log.log('guestAway', `guest ${shortId(member.id)} lost connection`)
    this.fire('guestAway', member.id)
  }

  private remove(id: string, reason: LeaveReason): void {
    const member = this.members.get(id)
    if (!member) return
    clearTimeout(member.graceTimer)
    this.members.delete(id)
    if (this.byPeer.get(member.peerId) === id) this.byPeer.delete(member.peerId)
    this.log.log('guestLeft', `guest ${shortId(id)} leaves (${reason})`)
    this.fire('guestLeave', id, reason)
  }
}

const shortId = (id: string) => id.slice(0, 6)
