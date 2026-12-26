import { translate } from './i18n'
import { useId, useState } from 'react'
import type { ModelState } from './ModelSettings'

type Approval = ModelState['approval']

export function ApprovalSettings({ saved, models, locked, status, onSave }: {
  saved: Approval
  models: { id: string; label: string }[]
  locked: boolean
  status: string
  onSave(approval: Approval): Promise<void>
}) {
  const id = useId()
  const [draft, setDraft] = useState<Approval | null>(null)
  const current = draft ?? saved
  const automatic = current.mode === 'assisted'
  const modelId = current.model_id
  const model = models.find(model => model.id === modelId)
  async function change(next: Approval) {
    if (locked) return
    if (next.mode === 'manual' && saved.mode === 'manual') return setDraft(null)
    setDraft(next)
    if (next.mode === 'assisted' && !next.model_id) return
    try { await onSave(next) }
    finally { setDraft(null) }
  }

  return <div className="approval-settings">
      <div className="approval-settings-panel">
        <div className="approval-settings-row">
          <h2 id={`${id}-mode`}>{translate("审批方式")}</h2>
          <div className="approval-mode" role="radiogroup" aria-labelledby={`${id}-mode`} data-automatic={automatic}>
            {([['manual', translate("手动")], ['assisted', translate("自动")]] as const).map(([mode, label]) => <label className="approval-mode-option" key={mode}>
              <input type="radio" name={`${id}-mode`} checked={current.mode === mode}
                disabled={locked} onChange={() => void change({ mode, model_id: '' })} />
              <span>{label}</span>
            </label>)}
          </div>
        </div>
        {automatic && <div className="approval-settings-row approval-model-row">
          <label htmlFor={`${id}-model`}>{translate("审批模型")}</label>
          <select id={`${id}-model`} value={modelId} disabled={locked || !models.length} onChange={event => void change({ mode: 'assisted', model_id: event.target.value })}>
            <option value="" disabled>{models.length ? translate("选择审批模型") : translate("请先在模型服务中添加模型")}</option>
            {modelId && !model && <option value={modelId} disabled>{translate("当前审批模型不可用")}</option>}
            {models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
          </select>
        </div>}
      </div>
      <p role="status" className="settings-operation-status">{draft && !modelId && automatic ? '' : status}</p>
  </div>
}
