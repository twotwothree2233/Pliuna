import type Database from 'better-sqlite3'

export type SelectedRequestMaterials = { mode: 'selected'; resource_ids: string[]; import_ids: string[] }
export type RequestMaterialScope = { mode: 'task-library' } | SelectedRequestMaterials
const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0)
export function selectedRequestMaterials(resource_ids: string[] = [], import_ids: string[] = []): SelectedRequestMaterials {
  return { mode: 'selected', resource_ids, import_ids }
}

export function requestMaterialScope(input: Record<string, unknown>): RequestMaterialScope {
  const scope = input.effective_materials as Partial<SelectedRequestMaterials> | { mode?: unknown } | undefined
  if (scope?.mode === 'task-library') return { mode: 'task-library' }
  if (scope?.mode === 'selected' && 'resource_ids' in scope && 'import_ids' in scope && ids(scope.resource_ids) && ids(scope.import_ids))
    return selectedRequestMaterials(scope.resource_ids, scope.import_ids)
  // Already accepted current requests may have the effective IDs in their original request row.
  if (scope === undefined && input.binding_version === 1 && input.material_scope === 'request' && ids(input.resource_ids) && ids(input.import_ids)) {
    const original = input.client_selection as Partial<SelectedRequestMaterials> | undefined
    if (ids(original?.resource_ids) && ids(original?.import_ids)) {
      if (![...input.resource_ids, ...input.import_ids, ...original.resource_ids, ...original.import_ids].length) return { mode: 'task-library' }
      return selectedRequestMaterials(input.resource_ids, input.import_ids)
    }
  }
  return selectedRequestMaterials()
}

export function effectiveRequestMaterials(db: Database.Database, task: string, request: string): RequestMaterialScope {
  const raw = db.prepare('SELECT input_json FROM requests WHERE id=? AND task_id=?').pluck().get(request, task) as string | undefined
  return raw ? requestMaterialScope(JSON.parse(raw)) : selectedRequestMaterials()
}
