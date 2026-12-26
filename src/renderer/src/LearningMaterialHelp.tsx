import { translate } from './i18n'
import { useEffect, useState } from 'react'
import type { GuidanceState } from '../../shared/learning-guidance'
import { hostRequest } from './ModelSettings'
import { LearningMessageText } from './TaskReply'

export function LearningMaterialHelp({ taskId, resourceId, revision }: { taskId: string; resourceId: string; revision: number }) {
  const [value, setValue] = useState<GuidanceState['reply']>()
  useEffect(() => {
    let valid = true, timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const state = await hostRequest<GuidanceState | null>({ type: 'host.learning.guidance', task_id: taskId })
        if (valid) setValue(state?.source?.resource_id === resourceId ? state.reply : undefined)
      } catch { if (valid) setValue(undefined) }
      if (valid) timer = setTimeout(refresh, 2200)
    }
    void refresh()
    return () => { valid = false; clearTimeout(timer) }
  }, [taskId, resourceId, revision])
  return value ? <section className="learning-medium" aria-label={translate("此材料的解释")}>
    <LearningMessageText taskId={taskId} message={{ id: value.message_id, text: value.text, sources: value.sources, role: 'assistant', kind: 'harness.answer', truncated: false,
      delivery: 'learning-text', ...(value.fragment ? { learning_fragment: true } : {}) }} />
  </section> : null
}
