import '@fontsource-variable/bricolage-grotesque'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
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
const COLORS = ['#7dd3a8', '#7cc4ff', '#f5a3c7', '#f0b866', '#b9a5ff', '#ff9a9a', '#6fe0d0', '#ffb27a']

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
  if (!t) return 'You are not in this game'
  if (!inBounds(to)) return 'Outside the board'
  if (!isFree(to)) return 'That cell is taken'
  const dist = Math.max(Math.abs(to[0] - t.pos[0]), Math.abs(to[1] - t.pos[1]))
  if (dist > MAX_STEP) return `Too far (maximum ${MAX_STEP} cells)`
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
  else if ('denied' in e) setStatus(e.denied, true)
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
        el.textContent = tok.name.slice(0, 1)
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
    li.classList.toggle('away', !!t.away)
    const dot = document.createElement('span')
    dot.className = 'dot'
    dot.textContent = t.name.slice(0, 1)
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = t.name + (t.id === myId ? ' (you)' : '')
    li.append(dot, name)
    const tag = document.createElement('span')
    tag.className = 'tag' + (t.id === hostId ? ' host' : '')
    tag.textContent = t.away ? 'offline' : t.id === hostId ? 'host' : ''
    li.append(tag)
    players.append(li)
  }
  renderTopology()
  renderConn()
}

/** Hub-and-spoke diagram: the host in the middle, every guest connected to it. */
function renderTopology() {
  const toks = Object.values(state.tokens)
  const host = toks.find((t) => t.id === hostId)
  const guests = toks.filter((t) => t.id !== hostId)
  const W = 260
  const H = 150
  const cx = W / 2
  const cy = H / 2
  const R = 52
  const parts: string[] = []
  guests.forEach((g, i) => {
    const a = (Math.PI * 2 * i) / Math.max(guests.length, 1) - Math.PI / 2
    const x = cx + Math.cos(a) * R * 1.55
    const y = cy + Math.sin(a) * R * 0.9
    parts.push(`<line class="link${g.away ? ' away' : ''}" x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>`)
    parts.push(`<circle class="nd${g.away ? ' away' : ''}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="14" fill="${g.color}"/>`)
    parts.push(`<text x="${x.toFixed(1)}" y="${y.toFixed(1)}">${g.name.slice(0, 1)}</text>`)
  })
  if (host) {
    parts.push(`<circle class="nd nd-host" cx="${cx}" cy="${cy}" r="18" fill="${host.color}"/>`)
    parts.push(`<text x="${cx}" y="${cy}">${host.name.slice(0, 1)}</text>`)
  }
  $('topology').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Connection diagram">${parts.join('')}</svg>`
}

function renderConn() {
  const el = $('conn')
  const retry = client.state.status === 'reconnecting'
  el.dataset['state'] = retry ? 'retry' : 'live'
  el.textContent = retry ? 'Reconnecting' : 'Connected'
}

function showGame(code: string, role: 'host' | 'guest') {
  lobby.hidden = true
  game.hidden = false
  $('room-code').textContent = code
  const badge = $('role')
  badge.textContent = role === 'host' ? 'Host, you are the server' : 'Guest'
  badge.dataset['role'] = role
  logEl.replaceChildren()
  setStatus(
    role === 'host'
      ? 'Share the code so others can join. Click a cell to move.'
      : 'Click a cell to ask the host to move you.'
  )
  render()
}

function refreshResume() {
  // The client remembers the room in sessionStorage; after a reload we offer to get back in.
  const saved = client.savedSession
  const btn = $('resume-btn')
  btn.hidden = !saved
  if (saved) btn.textContent = `Rejoin room ${saved.code}`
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
    throw new Error('The TURN servers JSON is not valid.')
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
        return 'No room with this code. Check the code and the connection type (both sides must match).'
      case 'room-full':
        return 'This room is full.'
      case 'version-mismatch':
        return 'The host runs a different protocol version.'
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
    log(`Move refused for ${state.tokens[from]?.name}: ${why}`)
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
  log(`${t.name} joined`)
})
client.on('guestAway', (id) => {
  client.broadcast({ presence: { id, away: true } })
  log(`${state.tokens[id]?.name ?? id} lost connection`)
})
client.on('guestBack', (id) => {
  client.broadcast({ presence: { id, away: false } })
  log(`${state.tokens[id]?.name ?? id} is back`)
})
client.on('guestLeave', (id) => {
  const name = state.tokens[id]?.name ?? id
  client.broadcast({ left: id })
  log(`${name} left`)
})

client.on('reconnecting', () => { setStatus('Connection lost, trying to get back in…', true); renderConn() })
client.on('reconnected', (resumed) => {
  setStatus(resumed ? 'Reconnected.' : 'Back in the room (new seat).')
  log('Reconnected to the room')
  renderConn()
})
client.on('ended', (reason) =>
  backToLobby(
    reason === 'lost'
      ? 'The connection to the host was lost.'
      : reason === 'kicked'
        ? 'The host removed you from the room.'
        : 'The host closed the room.'
  )
)

/* ------------------------------ flows ------------------------------ */
const TRANSPORT_KEY = 'peerodactyl-demo-transport'

async function startHost() {
  setLobbyMsg('Opening room…')
  try {
    state = { tokens: {} }
    const code = await client.hostRoom()
    myId = hostId = client.state.selfId ?? ''
    state.tokens[myId] = spawn(myId)
    showGame(code, 'host')
    log(`Room ${code} opened`)
  } catch (err) {
    setLobbyMsg(explain(err), true)
  }
}

async function startJoin(code: string, sessionId?: string) {
  if (!code.trim()) return setLobbyMsg('Enter a room code.', true)
  setLobbyMsg('Looking for the room…')
  try {
    await client.joinRoom(code, sessionId ? { sessionId } : {})
    try {
      sessionStorage.setItem(TRANSPORT_KEY, $<HTMLSelectElement>('transport').value)
    } catch {}
    myId = client.state.selfId ?? ''
    hostId = client.state.hostId ?? ''
    state = client.state.snapshot ?? { tokens: {} }
    showGame(client.state.code ?? code, 'guest')
    log(client.state.resumed ? 'Back in your seat' : 'Joined the room')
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
  setStatus('Code copied.')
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
