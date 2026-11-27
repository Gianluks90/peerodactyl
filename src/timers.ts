/**
 * In Node, timers keep the process alive; unref() lets it exit. In browsers
 * timers are plain numbers and this is a no-op.
 */
export function unref<T>(timer: T): T {
  ;(timer as unknown as { unref?: () => void }).unref?.()
  return timer
}
