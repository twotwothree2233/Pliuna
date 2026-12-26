import { vi } from 'vitest'
import { montyLimits } from '../../src/runtime/monty/contract'

export function controlMontyDeadline() {
  const schedule = globalThis.setTimeout
  let fire: (() => void) | undefined
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (ms === montyLimits.wall_ms) fire = () => callback(...args)
    return schedule(callback, ms, ...args)
  }) as typeof setTimeout)
  return {
    fire() {
      if (!fire) throw Error('Monty wall deadline was not scheduled')
      fire()
    },
    restore: () => timer.mockRestore()
  }
}
