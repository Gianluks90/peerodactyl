export interface Screams {
  hostStarted: string
  guestJoined: string
  guestLeft: string
  hostLeft: string
  guestAway: string
  guestBack: string
  reconnecting: string
  reconnected: string
  error: string
}

export const defaultScreams: Screams = {
  hostStarted: 'SKREEEEEE!',
  guestJoined: 'gyaaaaaaaaa!',
  guestLeft: 'kraaaa…',
  hostLeft: 'kraaaa… 💤',
  guestAway: 'skree…? 🌙',
  guestBack: 'gyaaaa! 🔄',
  reconnecting: 'skreeee…? 📡',
  reconnected: 'SKREEEE! ✅',
  error: 'SKRAAAWWK!!! 💥'
}

type Kind = keyof Screams

const COLORS: Record<Kind, string> = {
  hostStarted: '#2ecc71',
  guestJoined: '#3498db',
  guestLeft: '#95a5a6',
  hostLeft: '#95a5a6',
  guestAway: '#f1c40f',
  guestBack: '#1abc9c',
  reconnecting: '#f1c40f',
  reconnected: '#1abc9c',
  error: '#e74c3c'
}

export interface Logger {
  log(kind: Kind, text: string): void
}

export function createLogger(debug: boolean, screams?: Partial<Screams>): Logger {
  const words: Screams = { ...defaultScreams, ...screams }
  return {
    log(kind, text) {
      if (!debug) return
      const out = kind === 'error' ? console.error : console.log
      // %c is styled in browsers and silently ignored by Node.
      out(
        `%c🦅 peerodactyl%c ${text} ${words[kind]}`,
        `color:${COLORS[kind]};font-weight:bold`,
        'color:inherit'
      )
    }
  }
}
