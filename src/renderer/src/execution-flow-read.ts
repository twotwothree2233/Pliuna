import type { ExecutionFlowQuery, FlowDetail, FlowOverview } from '../../shared/execution-flow'

type Result = FlowOverview | FlowDetail
export type ReadFailure = 'offline' | 'unavailable' | 'generation' | 'error'
const flights = new Map<string, Promise<void>>()

/** Scope every response and pagination action to the current connection and selection. */
export class ExecutionFlowRead {
  private version = 0
  private latest = new Map<string, number>()
  private enabled = true
  private sequence = 0
  constructor(private task: string, private epoch: string, private request: (query: ExecutionFlowQuery) => Promise<Result>) {}

  changeConnection(enabled: boolean) { this.enabled = enabled; this.version++; this.latest.clear() }
  cancel(channel: string) { this.latest.delete(channel) }

  async read<T extends Result>(channel: string, query: ExecutionFlowQuery, result: (value: T) => void, failure: (reason: ReadFailure) => void) {
    if (!this.enabled || query.task_id !== this.task) return false
    const version = this.version, sequence = ++this.sequence
    this.latest.set(channel, sequence)
    const current = () => this.enabled && this.version === version && this.latest.get(channel) === sequence
    const key = JSON.stringify([this.task, this.epoch])
    // A view remount or reconnect must start a fresh read after the previous flight.
    if (channel === 'overview') {
      while (flights.has(key)) {
        await flights.get(key)
        if (!current()) return false
      }
    }
    let release: (() => void) | undefined
    if (channel === 'overview') flights.set(key, new Promise<void>(done => { release = done }))
    try {
      const value = await this.request(query)
      if (!current()) return false
      if (value.task_id !== this.task || value.runtime_epoch !== this.epoch || value.mode !== query.mode) {
        failure('generation'); return false
      }
      result(value as T)
      return true
    } catch (error) {
      if (!current()) return false
      const code = (error as { code?: string })?.code
      failure(code === 'EXECUTION_FLOW_UNAVAILABLE' ? 'unavailable' : ['OFFLINE', 'CONNECTION_LOST'].includes(code ?? '') ? 'offline' : 'error')
      return false
    } finally {
      if (release) { flights.delete(key); release() }
    }
  }
}
