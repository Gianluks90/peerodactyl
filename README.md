# 🦅 peerodactyl

P2P rooms where **one player acts as the server**. The host is authoritative:
guests send *intents*, the host decides and broadcasts *events*. Peerodactyl
knows nothing about your game, it only moves messages between host and guests.

> Status: v0.1.0, early but tested (54 tests, e2e in Chrome, real phone over mobile data). Live demo: https://gianluks90.github.io/peerodactyl/

```
npm install peerodactyl
```

## Quick start

Create **one** client, then host or join. Host and guest share the same API, so your code
does not care which role it plays. The library knows nothing about your game: you define the
types of intents (guest → host), events (host → everyone) and the snapshot (full state).

```ts
import { PeerodactylClient, trysteroTransport } from 'peerodactyl'
import { joinRoom } from 'trystero' // any Trystero strategy works (Nostr here)

type Intent = { move: [number, number] }
type Event = { moved: { by: string; to: [number, number] } }
type State = { tokens: Record<string, [number, number]> }

const pd = new PeerodactylClient<Intent, Event, State>({
  transport: trysteroTransport(joinRoom, { appId: 'my-unique-app-id' }, { turnUrl: 'https://…' })
})

// Host only: the single place where YOUR rules live (guests' intents and the host's own).
pd.setSnapshot(() => state)
pd.on('intent', (intent, from) => {
  if (!allowed(intent, from)) return
  pd.broadcast({ moved: { by: from, to: intent.move } })
})

// Everyone, host included: apply events with the same code.
pd.on('event', (e) => apply(e))
pd.on('snapshot', (s) => (state = s)) // guests: full state on join and after reconnections
pd.on('ended', (reason) => showLobby(reason)) // 'closed' | 'kicked' | 'lost'

const code = await pd.hostRoom()        // "K7QM": share it
await pd.joinRoom('K7QM')               // ...or join one
pd.sendIntent({ move: [3, 4] })         // same call for host and guest
pd.leave()
```

Render from `pd.state` (status, role, code, players with online/away, latency, snapshot...)
and `pd.subscribe(listener)`: it maps straight onto signals, `useSyncExternalStore`, stores.

After a page reload, `await pd.rejoin()` gets the guest its seat back (the client remembers the room in `sessionStorage`).

### Angular

```ts
// app.config.ts
import { providePeerodactyl } from 'peerodactyl/angular'
export const appConfig = {
  providers: [providePeerodactyl({ transport: trysteroTransport(joinRoom, { appId: 'my-app' }, { turnUrl }) })]
}

// any component or service
import { injectPeerodactyl } from 'peerodactyl/angular'
pd = injectPeerodactyl<Intent, Event, State>()
// template: @if (pd.status() === 'reconnecting') { 📡 } @for (p of pd.players(); track p.id) { ... }
// code:     await pd.client.hostRoom()
```

`@angular/core` (>= 17) is an optional peer dependency, only needed for `peerodactyl/angular`.

### Lower level

`host()` / `join()` return `HostRoom` / `GuestRoom` directly, if you want the raw pieces:

```ts
const room = await host<Intent, Event, State>({ transport })
room.on('intent', (intent, from) => room.broadcast(/* … */))
const guest = await join<Intent, Event, State>({ transport, code: room.code })
guest.on('event', apply)
guest.sendIntent({ move: [3, 4] })
```

## Pieces

| Piece | What it does |
| --- | --- |
| `PeerodactylClient` | **The entry point.** One object for host and guest: state + subscribe, events, intents, rejoin after reload |
| `peerodactyl/angular` | `providePeerodactyl()` / `injectPeerodactyl()`: the client's state as signals |
| `host()` / `HostRoom` | Opens a room, validates joins, receives intents, broadcasts events and snapshots |
| `join()` / `GuestRoom` | Finds the host by room code, gets the snapshot, sends intents |
| `Transport` | Tiny interface (`send`, `onMessage`, `onPeerJoin`, `onPeerLeave`, `leave`). Factories may be async |
| `trysteroTransport(joinRoom, config)` | Real P2P over Trystero (WebRTC + public signaling). You pass the `joinRoom` of the strategy you like, so peerodactyl has **no dependency** on Trystero |
| `broadcastChannelTransport()` | Tabs of the same browser talk to each other, no network. For dev, demos and tests |
| `createMemoryNetwork()` | In-process transport for unit tests: several "players", no browser |
| `debug: true` | Logs connection events with a dinosaur scream (`screams` is customisable) |

Not included on purpose: game rules, dice, maps, line of sight. Those live in your app.

## Heartbeat and reconnection

Phones lock, tabs reload, Wi-Fi drops. Peerodactyl handles it so your app doesn't have to.

- Every guest has a **stable id** (`guest.selfId`), the same across reconnections, so the host
  can key game state on it (a token, a character) without losing it.
- Guests ping the host; the host answers. Silence for `timeoutMs` (default 3 × `heartbeatMs`, 5 s)
  marks a guest **away**: `guestAway`. Its seat is kept for `graceMs` (default 60 s); after that
  `guestLeave(id, 'timeout')`. An explicit `leave()` frees the seat at once (`'bye'`), `kick()` gives `'kicked'`.
- When the guest comes back, `guestBack` fires and it gets a fresh snapshot (events missed while away are dropped, the snapshot replaces them).
- The guest side reconnects by itself (`reconnect: true`, `reconnectTimeoutMs`, default 30 s):
  `reconnecting` → `reconnected(resumed)`. Give up → `hostLeft('lost')`. Host closed → `hostLeft('closed')`, no retries.
- **Surviving a page reload**: save `guest.selfId` (e.g. in `sessionStorage`) and pass it as `join({ sessionId })`.
  The host gives the same seat back (`guest.resumed === true`).

```ts
host.on('guestAway', (id) => markOffline(id))
host.on('guestBack', (id) => markOnline(id))
host.on('guestLeave', (id, reason) => removeToken(id)) // 'bye' | 'timeout' | 'kicked'

const guest = await join({ transport, code, sessionId: saved?.sid })
guest.on('reconnecting', () => showBanner('📡 Reconnecting…'))
guest.on('reconnected', (resumed) => hideBanner())
guest.on('hostLeft', (reason) => goToLobby(reason)) // 'closed' | 'kicked' | 'lost'
sessionStorage.setItem('sid', guest.selfId)
```

Simulating failures in tests: `createMemoryNetwork()` offers `partition(peerId)` (silent drop), `heal(peerId)` and `kill(peerId)` (abrupt disconnect).

## TURN fallback (strict networks)

WebRTC tries a direct path first (STUN). On some networks (mobile carriers with CGNAT,
corporate firewalls) that fails and the peers need a **TURN relay** that forwards their traffic.
The signaling relays (Nostr) never carry game data, so TURN is a separate thing.

Trystero passes `turnConfig` / `rtcConfig` straight to WebRTC, and peerodactyl passes your config through:

```ts
const transport = trysteroTransport(joinRoom, {
  appId: 'adventurer-studio',
  turnConfig: [
    { urls: 'turn:YOUR-TURN-HOST:443?transport=tcp', username: '...', credential: '...' }
  ]
})
```

- **Recommended:** don't hardcode anything. Point `turnUrl` at a tiny endpoint (a Cloudflare Worker) that returns fresh credentials as `[{ urls, username, credential }]`:
  `trysteroTransport(joinRoom, { appId }, { turnUrl: 'https://your-worker.workers.dev' })`.
  Credentials are fetched when the room opens (cached 30 min); if the endpoint is down, peerodactyl carries on without TURN.
- Use the **same** TURN config on host and guests. Port 443 over TCP/TLS passes the strictest firewalls.
- Free-ish options (check current limits): Cloudflare Realtime TURN (1,000 GB/month free tier), Metered Open Relay (20 GB/month free), or your own `coturn`.
- Short-lived credentials are better than static ones: a tiny serverless function (Firebase Functions, Cloudflare Worker) can mint them and return the `turnConfig` before you call `host()`/`join()`. Never commit TURN secrets to a public repo.
- Only relayed traffic uses TURN bandwidth (a minority of connections); a game of small messages barely registers.

**Testing it**: in the demo open "🛰️ TURN", paste your servers as JSON and tick "Forza il relay"
(`rtcConfig: { iceTransportPolicy: 'relay' }`). If two devices still connect, the TURN works.
On a phone, switch Wi-Fi off and use mobile data to exercise the real worst case.

## Demo

```
npm install
npm run demo
```

Pick **"Due schede, senza rete"**, create a room in one tab, join with the code in another.
Pick **"P2P vero"** to go through Trystero (needs Internet; try it from two devices).
The host refuses moves longer than 3 cells: guests cannot cheat, that is the point.

## Live demo (GitHub Pages)

Pushing to `main` runs `.github/workflows/pages.yml`: typecheck, tests, build the
demo and publish it. One-time setup in the repo: **Settings → Pages → Source: GitHub Actions**.
The demo uses relative paths, so it works under any `https://<user>.github.io/<repo>/`.
HTTPS is required for the real-Internet mode (Trystero uses browser crypto that only
exists on secure pages), so test it from there on your phone, not from `http://<LAN-ip>`.

## Scripts

```
npm test              # vitest (memory, BroadcastChannel, fake Trystero, heartbeat, client, Angular)
npm run typecheck
npm run build         # tsup -> dist/
npm run demo          # vite dev server for demo/
npm run demo:build    # static build into demo-dist/
```

## Roadmap

1. ✅ Core, in-memory transport, tests
2. ✅ Trystero adapter, BroadcastChannel transport, demo page
3. ✅ Heartbeat / reconnection / resume after reload
4. ✅ TURN fallback (`turnUrl`), tested on a phone over mobile data with relay forced
5. ⬜ First integration (Adventurer Studio maps), then CyberCadungeon
6. ✅ Client service + Angular signals (`peerodactyl/angular`)
7. ✅ Published to npm

## Known limits

- The real-Internet path (Trystero over public relays) is covered by tests against a fake with the same API shape, not yet against live relays. Try the demo from two devices.
- Without a TURN server, peers behind strict NATs (some mobile or corporate networks) may fail to connect.
- If the host disappears, the room ends. Resuming from a saved checkpoint is up to the app.
