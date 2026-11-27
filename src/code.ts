// No 0/O or 1/I/L, so codes can be read aloud or typed from a phone without mistakes.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

/** Random, easy-to-share room code (default 4 chars ≈ 923k combinations). */
export function generateCode(length = 4): string {
  const bytes = new Uint8Array(length)
  globalThis.crypto.getRandomValues(bytes)
  let out = ''
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length]
  return out
}

/** Codes are case-insensitive and ignore stray spaces/dashes. */
export function normalizeCode(code: string): string {
  return code.trim().toUpperCase().replace(/[\s-]+/g, '')
}

/**
 * Secret id a guest keeps for the whole session. It is what lets the host
 * recognise a guest that reconnects, so it must be unguessable (128 bits).
 */
export function generateSessionId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}
