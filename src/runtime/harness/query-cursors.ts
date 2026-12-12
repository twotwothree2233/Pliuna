import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'

/** Stores query positions, never grants or copies of the selected data. */
export class QueryCursors {
  constructor(private db: Database.Database, private work: string, private kind: string) {}

  save<T>(value: T): string {
    const id = randomUUID()
    this.db.prepare('INSERT INTO harness_query_cursors VALUES (?,?,?,?)').run(id, this.work, this.kind, JSON.stringify(value))
    return id
  }

  load<T>(id: string): T {
    const row = this.db.prepare('SELECT body FROM harness_query_cursors WHERE id=? AND work_id=? AND kind=?')
      .pluck().get(id, this.work, this.kind) as string | undefined
    if (row === undefined) throw new ContractError('HARNESS_CURSOR_INVALID', 'Use a continuation from this work and query.')
    return JSON.parse(row) as T
  }
}
