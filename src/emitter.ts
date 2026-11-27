import type { Unsub } from './transport'

type Listener<A extends unknown[]> = (...args: A) => void

/** Tiny typed event emitter. Listener errors never break the emitter. */
export class Emitter<Events extends { [K in keyof Events]: unknown[] }> {
  private listeners = new Map<keyof Events, Set<Listener<never>>>()

  on<K extends keyof Events>(event: K, cb: Listener<Events[K]>): Unsub {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(cb as Listener<never>)
    return () => {
      set.delete(cb as Listener<never>)
    }
  }

  protected fire<K extends keyof Events>(event: K, ...args: Events[K]): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const cb of [...set]) {
      try {
        ;(cb as Listener<Events[K]>)(...args)
      } catch (err) {
        // A broken listener must not take the whole room down.
        console.error('[peerodactyl] listener threw', err)
      }
    }
  }

  protected clearListeners(): void {
    this.listeners.clear()
  }
}
