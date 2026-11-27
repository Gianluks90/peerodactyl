import {
  DestroyRef,
  InjectionToken,
  computed,
  inject,
  signal,
  type Provider,
  type Signal
} from '@angular/core'
import {
  PeerodactylClient,
  type ClientState,
  type ClientStatus,
  type PeerodactylClientOptions,
  type PlayerInfo
} from '../client'

export type { ClientState, ClientStatus, PeerodactylClientOptions, PlayerInfo }
export { PeerodactylClient }

/** The client plus its state as Angular signals. */
export interface PeerodactylSignals<I = unknown, E = unknown, S = unknown> {
  /** Use it to host, join, send intents, listen to `intent` / `event`... */
  readonly client: PeerodactylClient<I, E, S>
  readonly state: Signal<ClientState<S>>
  readonly status: Signal<ClientStatus>
  readonly role: Signal<'host' | 'guest' | null>
  readonly isHost: Signal<boolean>
  readonly code: Signal<string | null>
  readonly selfId: Signal<string | null>
  readonly players: Signal<readonly PlayerInfo[]>
  readonly latency: Signal<number | null>
  readonly snapshot: Signal<S | null>
  readonly endedReason: Signal<ClientState<S>['endedReason']>
}

/** Where the shared instance lives. Prefer `providePeerodactyl()` + `injectPeerodactyl()`. */
export const PEERODACTYL = new InjectionToken<PeerodactylSignals<any, any, any>>('PEERODACTYL')

function createSignals<I, E, S>(options: PeerodactylClientOptions): PeerodactylSignals<I, E, S> {
  const client = new PeerodactylClient<I, E, S>(options)
  const state = signal<ClientState<S>>(client.state)
  const off = client.subscribe((s) => state.set(s))
  inject(DestroyRef, { optional: true })?.onDestroy(() => {
    off()
    client.leave()
  })
  return {
    client,
    state: state.asReadonly(),
    status: computed(() => state().status),
    role: computed(() => state().role),
    isHost: computed(() => state().role === 'host'),
    code: computed(() => state().code),
    selfId: computed(() => state().selfId),
    players: computed(() => state().players),
    latency: computed(() => state().latency),
    snapshot: computed(() => state().snapshot),
    endedReason: computed(() => state().endedReason)
  }
}

/**
 * Register peerodactyl once (app config or a route's providers):
 *
 * ```ts
 * bootstrapApplication(App, {
 *   providers: [providePeerodactyl({ transport: trysteroTransport(joinRoom, { appId: 'my-app' }, { turnUrl }) })]
 * })
 * ```
 */
export function providePeerodactyl(options: PeerodactylClientOptions): Provider[] {
  return [{ provide: PEERODACTYL, useFactory: () => createSignals(options) }]
}

/**
 * Get the shared instance in any component or service:
 *
 * ```ts
 * pd = injectPeerodactyl<Intent, Event, State>()
 * // template: @if (pd.status() === 'reconnecting') { ... }  {{ pd.players().length }}
 * // code: await pd.client.hostRoom()
 * ```
 */
export function injectPeerodactyl<I = unknown, E = unknown, S = unknown>(): PeerodactylSignals<
  I,
  E,
  S
> {
  return inject(PEERODACTYL) as PeerodactylSignals<I, E, S>
}
