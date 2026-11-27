<h1 align="center">peerodactyl</h1>

<p align="center">
  Peer-to-peer game rooms where <b>one player is the server</b>.<br />
  Host-authoritative, reconnection-proof, and independent of your game.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/peerodactyl">npm</a> ·
  <a href="https://gianluks90.github.io/peerodactyl/">Live demo</a> ·
  <a href="#quick-start">Quick start</a>
</p>

---

One player hosts the room. Everyone else joins with a short code. Guests send **intents**
("I want to move here"), the host validates them against your rules and broadcasts **events**
("Bronto moved here"). Peerodactyl only carries those messages. It knows nothing about your game.

- **Host-authoritative.** One place holds the rules, so guests cannot cheat.
- **No game server to run.** Browsers connect directly over WebRTC.
- **Built for flaky connections.** Heartbeat, automatic reconnection and seat recovery after a page reload.
- **Transport-agnostic.** Real P2P through [Trystero](https://github.com/dmotz/trystero), same-browser tabs, or in-memory for tests.
- **Small and typed.** TypeScript throughout, no runtime dependencies, optional Angular signals.

> Early but tested: 54 unit tests, end-to-end runs in Chrome, and a real phone on mobile data.

```
npm install peerodactyl
```

## Quick start

Create one client, then host or join. Host and guest share the same API, so your code does not
care which role it plays. You define three types: intents (guest to host), events (host to
everyone) and the snapshot (the full state).

```ts
import { PeerodactylClient, trysteroTransport } from 'peerodactyl'
import { joinRoom } from 'trystero' // any Trystero strategy works

type Intent = { move: [number, number] }
type Event = { moved: { by: string; to: [number, number] } }
type State = { tokens: Record<string, [number, number]> }

const pd = new PeerodactylClient<Intent, Event, State>({
  transport: trysteroTransport(joinRoom, { appId: 'my-unique-app-id' })
})

// Host only: the single place where your rules live.
pd.setSnapshot(() => state)
pd.on('intent', (intent, from) => {
  if (!allowed(intent, from)) return
  pd.broadcast({ moved: { by: from, to: intent.move } })
})

// Everyone, host included: apply events with the same code.
pd.on('event', (e) => apply(e))
pd.on('snapshot', (s) => (state = s)) // guests: full state on join and after reconnection
pd.on('ended', (reason) => showLobby(reason)) // 'closed' | 'kicked' | 'lost'

const code = await pd.hostRoom() // "K7QM": share it
await pd.joinRoom('K7QM') // or join a room
pd.sendIntent({ move: [3, 4] }) // same call for host and guest
pd.leave()
```

Render from `pd.state` (status, role, code, players with online or away, latency, snapshot)
and `pd.subscribe(listener)`. It maps directly onto signals, `useSyncExternalStore` or any store.

After a page reload, `await pd.rejoin()` gives the guest its seat back. The client remembers
the room in `sessionStorage`.

### Angular

```ts
// app.config.ts
import { providePeerodactyl } from 'peerodactyl/angular'

export const appConfig = {
  providers: [providePeerodactyl({ transport: trysteroTransport(joinRoom, { appId: 'my-app' }) })]
}

// any component or service
import { injectPeerodactyl } from 'peerodactyl/angular'

pd = injectPeerodactyl<Intent, Event, State>()
// template: @if (pd.status() === 'reconnecting') { ... } @for (p of pd.players(); track p.id) { ... }
// code:     await pd.client.hostRoom()
```

`@angular/core` (17 or later) is an optional peer dependency, needed only for `peerodactyl/angular`.

### Lower level

`host()` and `join()` return `HostRoom` and `GuestRoom` directly, if you want the raw pieces.

```ts
const room = await host<Intent, Event, State>({ transport })
room.on('intent', (intent, from) => room.broadcast(/* ... */))

const guest = await join<Intent, Event, State>({ transport, code: room.code })
guest.on('event', apply)
guest.sendIntent({ move: [3, 4] })
```

## What is in the box

| Piece | Purpose |
| --- | --- |
| `PeerodactylClient` | The entry point. One object for host and guest: state, subscribe, events, intents, rejoin after reload |
| `peerodactyl/angular` | `providePeerodactyl()` and `injectPeerodactyl()`: the client state as signals |
| `host()` / `HostRoom` | Opens a room, validates joins, receives intents, broadcasts events and snapshots |
| `join()` / `GuestRoom` | Finds the host by room code, receives the snapshot, sends intents |
| `Transport` | A small interface (`send`, `onMessage`, `onPeerJoin`, `onPeerLeave`, `leave`). Factories may be async |
| `trysteroTransport()` | Real P2P over Trystero (WebRTC with public signaling). You pass the `joinRoom` you prefer, so peerodactyl has no dependency on it |
| `broadcastChannelTransport()` | Tabs of the same browser talk to each other, no network. For development, demos and tests |
| `createMemoryNetwork()` | In-process transport for unit tests, with simulated partitions and crashes |
| `debug: true` | Logs connection events, with a dinosaur scream (customise it with `screams`) |

Game rules, dice, maps and line of sight are not included on purpose. They belong to your app.

## Heartbeat and reconnection

Phones lock, tabs reload and Wi-Fi drops. Peerodactyl handles it so your app does not have to.

- Every guest has a **stable id** (`guest.selfId`) that survives reconnection, so the host can key
  game state on it (a token, a character) without losing it.
- Guests ping the host and the host answers. Silence for `timeoutMs` (default 3 × `heartbeatMs`)
  marks a guest **away** (`guestAway`). Its seat is kept for `graceMs` (default 60 s), then the
  host emits `guestLeave(id, 'timeout')`. An explicit `leave()` frees the seat at once (`'bye'`),
  and `kick()` reports `'kicked'`.
- When a guest returns, `guestBack` fires and it receives a fresh snapshot. Events missed while
  away are dropped, because the snapshot replaces them.
- The guest reconnects by itself (`reconnect: true`, `reconnectTimeoutMs`, default 30 s):
  `reconnecting`, then `reconnected(resumed)`. If it gives up, `hostLeft('lost')`. If the host
  closed the room, `hostLeft('closed')` and no retries.
- **Surviving a page reload:** save `guest.selfId` (for example in `sessionStorage`) and pass it
  as `join({ sessionId })`. The host gives the same seat back (`guest.resumed === true`).

```ts
host.on('guestAway', (id) => markOffline(id))
host.on('guestBack', (id) => markOnline(id))
host.on('guestLeave', (id, reason) => removeToken(id)) // 'bye' | 'timeout' | 'kicked'

const guest = await join({ transport, code, sessionId: saved?.sid })
guest.on('reconnecting', () => showBanner('Reconnecting...'))
guest.on('reconnected', (resumed) => hideBanner())
guest.on('hostLeft', (reason) => goToLobby(reason)) // 'closed' | 'kicked' | 'lost'
sessionStorage.setItem('sid', guest.selfId)
```

To simulate failures in tests, `createMemoryNetwork()` offers `partition(peerId)` (silent drop),
`heal(peerId)` and `kill(peerId)` (abrupt disconnect).

## TURN fallback for strict networks

WebRTC tries a direct path first (STUN). On some networks, such as mobile carriers with CGNAT or
corporate firewalls, that fails and the peers need a **TURN relay** to forward their traffic.
The signaling relays only help peers find each other and never carry game data, so TURN is a
separate concern.

This is a one-time setup **for you, the developer**. Your players never see it.

The simplest way is to point `turnUrl` at a tiny endpoint (for example a Cloudflare Worker) that
returns fresh credentials as `[{ urls, username, credential }]`.

```ts
trysteroTransport(joinRoom, { appId: 'my-game' }, { turnUrl: 'https://your-worker.workers.dev' })
```

Credentials are fetched when the room opens and cached for 30 minutes. If the endpoint is down,
peerodactyl carries on without TURN. You can also pass static servers:

```ts
trysteroTransport(joinRoom, {
  appId: 'my-game',
  turnConfig: [{ urls: 'turn:YOUR-TURN-HOST:443?transport=tcp', username: '...', credential: '...' }]
})
```

- Use the same TURN configuration on host and guests. Port 443 over TCP or TLS passes the strictest firewalls.
- Options to consider (check current limits): Cloudflare Realtime TURN, Metered Open Relay, or your own `coturn`.
- Short-lived credentials beat static ones. Never commit TURN secrets to a public repository.
- Only relayed connections use TURN bandwidth, and a game made of small messages barely registers.

**Testing it.** In the demo, open "Network options", add your TURN endpoint and tick "Force relay".
If two devices still connect, your TURN setup works. On a phone, turn Wi-Fi off and use mobile data
to exercise the real worst case.

## Try the demo

The live demo is at **https://gianluks90.github.io/peerodactyl/**. To run it locally:

```
npm install
npm run demo
```

Pick **Same browser, two tabs** to create a room in one tab and join it from another, with no
network involved. Pick **Over the internet** to go through Trystero, and try it from two devices.
The host refuses moves longer than three cells: guests cannot cheat, which is the whole point.

Pushing to `master` runs `.github/workflows/pages.yml`, which type-checks, tests, builds the demo
and publishes it to GitHub Pages. One-time setup: **Settings, Pages, Source: GitHub Actions**.
Internet mode requires HTTPS (Trystero relies on browser crypto that only exists on secure pages),
so test it from the published site rather than from `http://<LAN-ip>`.

## Scripts

```
npm test              # vitest: memory, BroadcastChannel, fake Trystero, heartbeat, client, Angular
npm run typecheck
npm run build         # tsup, output in dist/
npm run demo          # vite dev server for demo/
npm run demo:build    # static build in demo-dist/
```

## Roadmap

- [x] Core, in-memory transport, tests
- [x] Trystero adapter, BroadcastChannel transport, demo
- [x] Heartbeat, reconnection, resume after reload
- [x] TURN fallback (`turnUrl`), verified on a phone over mobile data
- [x] Client service and Angular signals
- [x] Published to npm
- [ ] First production integrations (virtual tabletop maps, dungeon crawler)
- [ ] Alternative signaling, so peers can find each other without public Nostr relays

## Known limits

- Peers still find each other through public signaling relays (Nostr by default). Game data does not go through them, but their availability matters.
- Without a TURN server, peers behind strict NATs may fail to connect.
- If the host disappears, the room ends. Resuming from a saved checkpoint is up to your app.

## License

MIT
