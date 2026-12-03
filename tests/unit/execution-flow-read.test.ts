import { expect, it, vi } from 'vitest'
import type { ExecutionFlowQuery, FlowOverview } from '../../src/shared/execution-flow'
import { ExecutionFlowRead } from '../../src/renderer/src/execution-flow-read'

const scope = (task_id: string, mode: 'overview' = 'overview'): ExecutionFlowQuery => ({ type: 'host.execution.flow', task_id, mode })
const value = (task_id: string, runtime_epoch: string): FlowOverview => {
  const page = { items: [], total: 0, reset: false, next_cursor: null }
  return { task_id, runtime_epoch, mode: 'overview', groups: { attention: page, active: page, ended: page } }
}
const deferred = <T,>() => {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

it('serializes an overview, discards an interrupted reply and rereads after reconnect', async () => {
  const before = deferred<FlowOverview>(), after = deferred<FlowOverview>(), show = vi.fn(), failure = vi.fn()
  const request = vi.fn().mockReturnValueOnce(before.promise).mockReturnValueOnce(after.promise)
  const reader = new ExecutionFlowRead('task', 'epoch', request)
  const outstanding = reader.read('overview', scope('task'), show, failure)
  reader.changeConnection(false)
  await reader.read('overview', scope('task'), show, failure)
  reader.changeConnection(true)
  const reconnected = reader.read('overview', scope('task'), show, failure)
  expect(request).toHaveBeenCalledTimes(1)
  before.resolve(value('task', 'epoch')); await outstanding
  expect(show).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(2)
  after.resolve(value('task', 'epoch')); await reconnected
  expect(show).toHaveBeenCalledExactlyOnceWith(value('task', 'epoch'))
  expect(failure).not.toHaveBeenCalled()
})

it('ignores an old detail, response after task switch, and a stale workspace epoch', async () => {
  const first = deferred<FlowOverview>(), second = deferred<FlowOverview>(), third = deferred<FlowOverview>()
  const show = vi.fn(), fail = vi.fn()
  const reader = new ExecutionFlowRead('task', 'before', vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise))
  const a = reader.read('detail', scope('task'), show, fail)
  const b = reader.read('detail', scope('task'), show, fail)
  second.resolve(value('task', 'before')); await b
  first.resolve(value('task', 'before')); await a
  expect(show).toHaveBeenCalledTimes(1)
  const c = reader.read('detail', scope('task'), show, fail)
  reader.changeConnection(false)
  const next = new ExecutionFlowRead('other', 'after', async () => value('other', 'before'))
  await next.read('overview', scope('other'), show, fail)
  third.resolve(value('task', 'before')); await c
  expect(fail).toHaveBeenCalledExactlyOnceWith('generation')
  expect(show).toHaveBeenCalledTimes(1)
})

it('reports failed reads separately from a successful empty result and never writes', async () => {
  const show = vi.fn(), fail = vi.fn(), request = vi.fn().mockRejectedValueOnce(Error('unavailable')).mockResolvedValueOnce(value('task', 'epoch'))
  const reader = new ExecutionFlowRead('task', 'epoch', request)
  await reader.read('overview', scope('task'), show, fail)
  expect(fail).toHaveBeenCalledExactlyOnceWith('error'); expect(show).not.toHaveBeenCalled()
  await reader.read('overview', scope('task'), show, fail)
  expect(show).toHaveBeenCalledExactlyOnceWith(value('task', 'epoch'))
  expect(request.mock.calls.map(([input]) => input)).toEqual([scope('task'), scope('task')])
})
