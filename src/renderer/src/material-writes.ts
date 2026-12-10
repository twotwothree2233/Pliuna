import { useEffect, useRef } from 'react'
import { hostRequest } from './ModelSettings'

export const materialWrite = { composer: 'request-material-write', library: 'material-library-write', text: 'material-text' } as const

export function useMaterialWrites(generation?: string) {
  const scope = useRef({ generation, imports: new Map<string, string>() })
  if (generation && scope.current.generation !== generation) scope.current = { generation, imports: new Map() }
  const current = scope.current
  const refresh = async () => {
    await Promise.all([...current.imports].map(async ([operation_id, task_id]) => {
      try {
        const { state } = await hostRequest<{ state: string }>({ type: 'material.status', task_id, operation_id })
        if (!['waiting', 'importing'].includes(state)) current.imports.delete(operation_id)
      } catch (error) {
        if (['IMPORT_NOT_FOUND', 'TASK_NOT_FOUND'].includes((error as { code?: string })?.code ?? '')) current.imports.delete(operation_id)
      }
    }))
  }
  useEffect(() => {
    const timer = setInterval(() => { if (current.imports.size) void refresh() }, 1000)
    return () => clearInterval(timer)
  }, [current])
  return {
    track(task: string, ids: string[]) { for (const id of ids) current.imports.set(id, task) },
    async assertSettled(dirty: ReadonlySet<string>) {
      const hasLocalWrite = () => Object.values(materialWrite).some(key => dirty.has(key))
      const error = () => new Error('请先保存材料文本，或核对原材料写入结果。维护尚未开始。')
      if (hasLocalWrite()) throw error()
      if (current.imports.size) await refresh()
      if (scope.current !== current || current.imports.size || hasLocalWrite()) throw error()
    },
  }
}
