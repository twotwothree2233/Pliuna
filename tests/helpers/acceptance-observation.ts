export async function observeAcceptance<State, Snapshot>(options: {
  read: () => State
  complete: (state: State) => boolean
  capture: (state: State) => Snapshot
  durationMs: number
  clock: () => number
  pause: (ms: number) => Promise<unknown>
}) {
  const deadlineMs = options.clock() + options.durationMs
  for (;;) {
    const state = options.read(), atMs = options.clock()
    const complete = options.complete(state)
    if (complete || atMs >= deadlineMs) {
      // No await between observing the state and collecting the corresponding facts.
      return { atMs, deadlineMs, reason: complete ? 'settled' as const : 'deadline' as const, snapshot: options.capture(state) }
    }
    await options.pause(Math.min(350, deadlineMs - atMs))
  }
}
