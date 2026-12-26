import type Database from 'better-sqlite3'

// A removal changes the active library, while the original association remains
// readable by ID for existing requests, provenance and published content.
function deleted(task: string, resource: string): string {
  return `EXISTS (SELECT 1 FROM records removal WHERE removal.task_id=${task} AND removal.kind='material.removed' AND json_extract(removal.payload_json,'$.resource_id')=${resource})`
}

export function materialRemoved(task: string, resource: string): string {
  return `(${deleted(task, resource)} OR EXISTS (SELECT 1 FROM library_bindings withdrawn WHERE withdrawn.task_id=${task} AND withdrawn.resource_id=${resource} AND withdrawn.active=0))`
}

export function isMaterialRemoved(db: Database.Database, task: string, resource: string): boolean {
  return db.prepare(`SELECT ${deleted('?', '?')}`).pluck().get(task, resource) === 1
}

export function materialUnavailable(db: Database.Database, task: string, resource: string): boolean {
  return db.prepare(`SELECT ${materialRemoved('@task', '@resource')}`).pluck().get({ task, resource }) === 1
}
