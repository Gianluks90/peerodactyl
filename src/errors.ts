export type ErrorCode =
  | 'host-not-found'
  | 'version-mismatch'
  | 'room-full'
  | 'transport'

export class PeerodactylError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'PeerodactylError'
    this.code = code
  }
}
