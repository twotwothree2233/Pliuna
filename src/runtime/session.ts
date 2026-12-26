import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { ModelRequest } from '../shared/contracts.generated'
import { ContractError } from '../shared/validation'
import type { LearningHarnessRuntime } from './learning/harness-runtime'
import type { ModelService } from './model/service'
import type { PluginActionContext } from './plugins/actions'
import type { RecoveryManager } from './storage/recovery'
import type { RestoreJournal } from './storage/restore-journal'

export const id = () => randomUUID()
export const now = () => new Date().toISOString()
export const json = JSON.stringify
export function fail(code: string, message: string): never { throw new ContractError(code, message) }

export type Row = Record<string, any>
export type ExecutionActionContext = PluginActionContext | {
  id: string
  signal: AbortSignal
  valid(): void
  identity?: never
  owner?: never
  authorize?(request: unknown): void
}
export type SurfaceWrite = Extract<ModelRequest, { type: 'write' }> & {
  input: Extract<Extract<ModelRequest, { type: 'write' }>['input'], { type: 'surface.update' }>
}

export interface RuntimeSession {
  readonly root: string
  readonly db: Database.Database
  readonly epoch: string
  readonly closed: boolean
  readonly learningHarness: LearningHarnessRuntime
  readonly recovery: Pick<RecoveryManager, 'assertWrite' | 'status'>
  readonly journal: Pick<RestoreJournal, 'assertResource' | 'selected'>
  readonly models: Pick<ModelService, 'acquire' | 'request' | 'approvalModel' | 'setApprovalModel'>
  one(sql: string, ...args: unknown[]): Row
  task(taskId: string): Row
  record(taskId: string, kind: string, payload: unknown): string
}
