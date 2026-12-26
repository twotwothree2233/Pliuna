import type Database from 'better-sqlite3'
import type { Snapshot } from '../../shared/types'
import { currentWorkspacePageSql } from '../learning/harness-identity'

type Layout = NonNullable<Snapshot['surface']['layout']>

export function workspaceViewIds(db: Database.Database, task: string, surface: string): Set<string> {
  const ids = db.prepare(`SELECT v.id FROM views v WHERE v.surface_id=@surface
    AND ${currentWorkspacePageSql('@task', 'v.id', 'v.revision')}`).pluck().all({ surface, task }) as string[]
  return new Set(ids)
}

export function filterWorkspaceLayout(layout: Layout, visible: ReadonlySet<string>): Layout {
  return { ...layout, slots: layout.slots.map(slot => ({ ...slot, groups: slot.groups.flatMap(group => {
    const views = group.views.filter(view => visible.has(view))
    if (!views.length) return []
    return [{ ...group, views, ...(group.column_weights ? {
      column_weights: group.column_weights.filter((_, index) => visible.has(group.views[index]!)),
    } : {}) }]
  }) })) }
}
