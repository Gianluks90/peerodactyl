import {
  broadcastChannelTransport,
  PeerodactylClient,
  PeerodactylError,
  trysteroTransport,
  type TransportFactory
} from '../src'

/* ------------------------------------------------------------------ *
 * Game model. Peerodactyl knows nothing about this: it only carries
 * intents (guest -> host) and events/snapshots (host -> guests).
 * ------------------------------------------------------------------ */
type Pos = [number, number]
type Token = { id: string; name: string; color: string; pos: Pos; away?: boolean }
type State = { tokens: Record<string, Token> }
type Intent = { move: Pos }
type GameEvent =
  | { joined: Token }
  | { moved: { id: string; to: Pos } }
  | { left: string }
  | { presence: { id: string; away: boolean } }
  | { denied: string }

const COLS = 12
const ROWS = 8
const MAX_STEP = 3 // the host enforces this: guests cannot cheat
const NAMES = ['Rex', 'Bronto', 'Raptor', 'Trike', 'Stego', 'Ptero', 'Anky', 'Dilo']
const COLORS = ['#4ade80', '#38bdf8', '#f472b6', '#fbbf24', '#a78bfa', '#fb7185', '#34d399', '#f97316']

let myId = ''
let hostId = ''
let state: State = { tokens: {} }

/* ------------------------------ DOM ------------------------------- */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const lobby = $('lobby')
const game = $('game')
const board = $('board')
const players = $('players')
const statusEl = $('status')
const lobbyMsg = $('lobby-msg')
const logEl = $('log')

function setLobbyMsg(text: string, error = false) {
  lobbyMsg.textContent = text
  lobbyMsg.classList.toggle('error', error)
}

function setStatus(text: string, error = false) {
  statusEl.textContent = text
  statusEl.classList.toggle('error', error)
}

function log(text: string) {
  const li = document.createElement('li')
  li.textContent = text
  logEl.prepend(li)
}

/* ---------------------------- game rules --------------------------- */
const inBounds = ([x, y]: Pos) => x >= 0 && y >= 0 && x < COLS && y < ROWS
const sameCell = (a: Pos, b: Pos) => a[0] === b[0] && a[1] === b[1]
const isFree = (p: Pos) => !Object.values(state.tokens).some((t) => sameCell(t.pos, p))

function spawn(id: string): Token {
  const used = Object.values(state.tokens)
  const i = used.length
  let pos: Pos
  do {
    pos = [Math.floor(Math.random() * COLS), Math.floor(Math.random() * ROWS)]
  } while (!isFree(pos))
  return {
    id,
    name: NAMES[i % NAMES.length] ?? 'Dino',
    color: COLORS[i % COLORS.length] ?? '#fff',
    pos
  }
}

/** Host-only: the single place where moves are validated. Returns an error text or null. */
function validateMove(id: string, to: Pos): string | null {
  const t = state.tokens[id]
  if (!t) return 'Non sei in partita'
  if (!inBounds(to)) return 'Fuori dalla mappa'
  if (!isFree(to)) return 'Casella occupata'
  const dist = Math.max(Math.abs(to[0] - t.pos[0]), Math.abs(to[1] - t.pos[1]))
  if (dist > MAX_STEP) return `Troppo lontano (massimo ${MAX_STEP} caselle)`
  return null
}

function applyEvent(e: GameEvent) {
  if ('joined' in e) state.tokens[e.joined.id] = e.joined
  else if ('moved' in e) {
    const t = state.tokens[e.moved.id]
    if (t) t.pos = e.moved.to
  } else if ('left' in e) delete state.tokens[e.left]
  else if ('presence' in e) {
    const t = state.tokens[e.presence.id]
    if (t) t.away = e.presence.away
  }
  else if ('denied' in e) setStatus('🚫 ' + e.denied, true)
}

/* ----------------------------- rendering --------------------------- */
function render() {
  board.style.setProperty('--cols', String(COLS))
  board.replaceChildren()
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const cell = document.createElement('div')
      cell.className = 'cell'
      cell.dataset['x'] = String(x)
      cell.dataset['y'] = String(y)
      const tok = Object.values(state.tokens).find((t) => t.pos[0] === x && t.pos[1] === y)
      if (tok) {
        const el = document.createElement('div')
        el.className = 'token' + (tok.id === myId ? ' me' : '') + (tok.away ? ' away' : '')
        el.style.setProperty('--c', tok.color)
        el.textContent = '🦖'
        el.title = tok.name
        cell.append(el)
      }
      board.append(cell)
    }
  }

  players.replaceChildren()
  for (const t of Object.values(state.tokens)) {
    const li = document.createElement('li')
    li.style.setProperty('--c', t.color)
    const tags = [t.id === myId ? 'tu' : '', t.id === hostId ? 'host' : '', t.away ? 'offline' : ''].filter(Boolean)
    li.textContent = `🦖 ${t.name}${tags.length ? ` (${tags.join(', ')})` : ''}`
    players.append(li)
  }
}

function showGame(code: string, role: 'host' | 'guest') {
  lobby.hidden = true
  game.hidden = false
  $('room-code').textContent = code
  const badge = $('role')
  badge.textContent = role === 'host' ? '👑 Host (il server sei tu)' : '🐣 Ospite'
  badge.classList.toggle('guest', role === 'guest')
  logEl.replaceChildren()
  setStatus(
    role === 'host'
      ? 'Condividi il codice: gli altri entrano da qui. Clicca una casella per muoverti.'
      : 'Clicca una casella per chiedere all\'host di muoverti.'
  )
  render()
}

function refreshResume() {
  // The client remembers the room in sessionStorage; after a reload we offer to get back in.
  const saved = client.savedSession
  const btn = $('resume-btn')
  btn.hidden = !saved
  if (saved) btn.textContent = `↩️ Rientra nella stanza ${saved.code}`
}

function backToLobby(message = '') {
  state = { tokens: {} }
  game.hidden = true
  lobby.hidden = false
  setLobbyMsg(message)
  refreshResume()
}

/* ------------------------------ transport -------------------------- */
const TURN_KEY = 'peerodactyl-demo-turn'
type TurnServer = { urls: string | string[]; username?: string; credential?: string }

/** TURN credentials stay on this device (localStorage): never commit them to the repo. */
function readTurn(): TurnServer[] | undefined {
  const raw = $<HTMLTextAreaElement>('turn-json').value.trim()
  try {
    localStorage.setItem(TURN_KEY, raw)
  } catch {}
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    throw new Error('Il JSON del server TURN non è valido.')
  }
}
try {
  $<HTMLTextAreaElement>('turn-json').value = localStorage.getItem(TURN_KEY) ?? ''
} catch {}

const TURN_URL_KEY = 'peerodactyl-demo-turn-url'
function readTurnUrl(): string | undefined {
  const v = $<HTMLInputElement>('turn-url').value.trim()
  try {
    localStorage.setItem(TURN_URL_KEY, v)
  } catch {}
  return v || undefined
}
try {
  $<HTMLInputElement>('turn-url').value = localStorage.getItem(TURN_URL_KEY) ?? ''
} catch {}

async function makeTransport(): Promise<TransportFactory> {
  const kind = $<HTMLSelectElement>('transport').value
  if (kind === 'trystero') {
    // Loaded on demand so the offline mode stays light.
    const { joinRoom } = await import('trystero')
    const turnConfig = readTurn()
    const forceRelay = $<HTMLInputElement>('force-relay').checked
    const turnUrl = readTurnUrl()
    return trysteroTransport(
      joinRoom,
      {
        appId: 'peerodactyl-demo',
        ...(turnConfig ? { turnConfig } : {}),
        ...(forceRelay ? { rtcConfig: { iceTransportPolicy: 'relay' as const } } : {})
      },
      turnUrl ? { turnUrl } : {}
    )
  }
  return broadcastChannelTransport({ prefix: 'peerodactyl-demo' })
}

function explain(err: unknown): string {
  if (err instanceof PeerodactylError) {
    switch (err.code) {
      case 'host-not-found':
        return 'Nessuna stanza con questo codice. Controlla il codice e il tipo di trasporto (deve essere lo stesso).'
      case 'room-full':
        return 'La stanza è piena.'
      case 'version-mismatch':
        return 'L\'host usa una versione diversa del protocollo.'
    }
  }
  return err instanceof Error ? err.message : String(err)
}

/* --------------------------- the client ---------------------------- */
// One object for host and guest. The transport is chosen lazily, when a room opens.
const client = new PeerodactylClient<Intent, GameEvent, State>({
  transport: async (roomId) => (await makeTransport())(roomId),
  debug: true,
  maxGuests: 7,
  joinTimeoutMs: 12_000
})
client.setSnapshot(() => state)

// Host only: the single place where intents (guests' and the host's own) are validated.
client.on('intent', ({ move }, from) => {
  const why = validateMove(from, move)
  if (why) {
    client.sendTo(from, { denied: why })
    log(`Mossa rifiutata a ${state.tokens[from]?.name}: ${why}`)
    return
  }
  client.broadcast({ moved: { id: from, to: move } })
})

// Everyone (host included) applies the same events with the same code.
client.on('event', (e) => {
  applyEvent(e)
  if ('moved' in e) setStatus('')
  render()
})
client.on('snapshot', (s) => {
  state = s
  render()
})

client.on('guestJoin', (id) => {
  const t = spawn(id)
  client.broadcast({ joined: t })
  log(`${t.name} è entrato`)
})
client.on('guestAway', (id) => {
  client.broadcast({ presence: { id, away: true } })
  log(`${state.tokens[id]?.name ?? id} ha perso la connessione 🌙`)
})
client.on('guestBack', (id) => {
  client.broadcast({ presence: { id, away: false } })
  log(`${state.tokens[id]?.name ?? id} è tornato 🔄`)
})
client.on('guestLeave', (id) => {
  const name = state.tokens[id]?.name ?? id
  client.broadcast({ left: id })
  log(`${name} è uscito`)
})

client.on('reconnecting', () => setStatus('📡 Connessione persa, provo a rientrare…', true))
client.on('reconnected', (resumed) => {
  setStatus(resumed ? '✅ Riconnesso!' : '✅ Rientrato (nuovo posto)')
  log('Riconnesso alla stanza')
})
client.on('ended', (reason) =>
  backToLobby(
    reason === 'lost'
      ? '📡 Ho perso il collegamento con l\'host.'
      : reason === 'kicked'
        ? '🥾 L\'host ti ha espulso.'
        : '🦕 L\'host ha lasciato la stanza.'
  )
)

/* ------------------------------ flows ------------------------------ */
const TRANSPORT_KEY = 'peerodactyl-demo-transport'

async function startHost() {
  setLobbyMsg('Apro la stanza…')
  try {
    state = { tokens: {} }
    const code = await client.hostRoom()
    myId = hostId = client.state.selfId ?? ''
    state.tokens[myId] = spawn(myId)
    showGame(code, 'host')
    log(`Stanza ${code} aperta`)
  } catch (err) {
    setLobbyMsg(explain(err), true)
  }
}

async function startJoin(code: string, sessionId?: string) {
  if (!code.trim()) return setLobbyMsg('Scrivi il codice della stanza.', true)
  setLobbyMsg('Cerco la stanza…')
  try {
    await client.joinRoom(code, sessionId ? { sessionId } : {})
    try {
      sessionStorage.setItem(TRANSPORT_KEY, $<HTMLSelectElement>('transport').value)
    } catch {}
    myId = client.state.selfId ?? ''
    hostId = client.state.hostId ?? ''
    state = client.state.snapshot ?? { tokens: {} }
    showGame(client.state.code ?? code, 'guest')
    log(client.state.resumed ? 'Rientrato nel tuo posto' : 'Entrato nella stanza')
  } catch (err) {
    setLobbyMsg(explain(err), true)
  }
}

/* ------------------------------- events ---------------------------- */
board.addEventListener('click', (ev) => {
  const cell = (ev.target as HTMLElement).closest<HTMLElement>('.cell')
  if (!cell || client.state.status === 'idle') return
  const to: Pos = [Number(cell.dataset['x']), Number(cell.dataset['y'])]
  // Same call for host and guest: the host's own intent goes through the same validation.
  client.sendIntent({ move: to })
})

$('host-btn').addEventListener('click', () => void startHost())
$('join-btn').addEventListener('click', () => void startJoin($<HTMLInputElement>('code').value))
$('code').addEventListener('keydown', (ev) => {
  if ((ev as KeyboardEvent).key === 'Enter') void startJoin($<HTMLInputElement>('code').value)
})
$('copy').addEventListener('click', () => {
  void navigator.clipboard?.writeText($('room-code').textContent ?? '')
  setStatus('Codice copiato 📋')
})
$('leave').addEventListener('click', () => {
  client.leave()
  backToLobby()
})
$('resume-btn').addEventListener('click', () => {
  const saved = client.savedSession
  if (!saved) return
  try {
    const t = sessionStorage.getItem(TRANSPORT_KEY)
    if (t) $<HTMLSelectElement>('transport').value = t
  } catch {}
  void startJoin(saved.code, saved.sessionId)
})
refreshResume()
