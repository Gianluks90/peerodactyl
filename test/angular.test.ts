import { Injector, runInInjectionContext } from '@angular/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { injectPeerodactyl, providePeerodactyl } from '../src/angular'
import { createMemoryNetwork } from '../src'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('peerodactyl/angular', () => {
  it('exposes the room as signals, one shared instance per injector', async () => {
    const net = createMemoryNetwork()
    const options = { transport: net.factory, storageKey: false as const, heartbeatMs: 1000 }
    const a = Injector.create({ providers: providePeerodactyl(options) })
    const b = Injector.create({ providers: providePeerodactyl(options) })
    const host = runInInjectionContext(a, () => injectPeerodactyl())
    const guest = runInInjectionContext(b, () => injectPeerodactyl())
    expect(runInInjectionContext(a, () => injectPeerodactyl())).toBe(host)

    expect(host.status()).toBe('idle')
    const code = await host.client.hostRoom()
    expect(host.status()).toBe('hosting')
    expect(host.isHost()).toBe(true)
    expect(host.code()).toBe(code)
    expect(host.players()).toHaveLength(1)

    await guest.client.joinRoom(code)
    await vi.advanceTimersByTimeAsync(50)
    expect(guest.status()).toBe('connected')
    expect(guest.isHost()).toBe(false)
    expect(host.players()).toHaveLength(2)

    guest.client.leave()
    host.client.leave()
    expect(host.status()).toBe('idle')
  })
})
