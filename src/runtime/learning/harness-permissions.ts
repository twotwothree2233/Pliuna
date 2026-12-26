import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import type { ModelRequest } from '../../shared/contracts.generated'
import { materialRemoved } from '../materials/removals'
import { workspaceResourceSql } from './harness-identity'

export class LearningToolGrant {
  private readonly capabilities: Set<string>

  constructor(private readonly db: Database.Database, private readonly task: string, private readonly materials: readonly string[] | (() => readonly string[]), capabilities: readonly string[]) {
    this.capabilities = new Set(capabilities)
  }

  material(task: string, id: string): void {
    if (task !== this.task || !(typeof this.materials === 'function' ? this.materials() : this.materials).includes(id) || !this.db.prepare(`SELECT 1 FROM task_resources t JOIN tasks k ON k.id=t.task_id
      WHERE t.task_id=? AND t.resource_id=? AND k.state='active' AND NOT ${materialRemoved('t.task_id', 't.resource_id')}
      AND ${workspaceResourceSql('t.task_id', 't.resource_id')}`).get(task, id))
      throw new ContractError('HARNESS_SCOPE_DENIED', 'Use a currently authorized material bound to this request')
  }

  authorize(task: string, request: ModelRequest): void {
    if (task === this.task) {
      if (request.type === 'read' && request.input.target.kind === 'resource') return this.material(task, request.input.target.id)
      if (request.type === 'call' && this.capabilities.has(request.input.capability)) {
        for (const reference of request.input.references) {
          if (reference.target.kind !== 'resource') throw new ContractError('HARNESS_SCOPE_DENIED', 'Plugin references must be authorized materials')
          this.material(task, reference.target.id)
        }
        return
      }
    }
    throw new ContractError('HARNESS_SCOPE_DENIED', 'The call cannot extend its task or tool grants')
  }
}
