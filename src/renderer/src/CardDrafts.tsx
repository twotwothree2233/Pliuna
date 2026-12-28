import { translate } from './i18n'
import { InlineMarkup } from './InlineMarkup'
import { GenerationPreview } from './GenerationPreview'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { CardProposal, CardSource } from '../../shared/card-drafts'
import type { HostCapabilities } from '../../shared/types'
import { AgentDialog } from './Dialog'
import { hostRequest } from './host-request'
import { studyKey, studyWrite } from './study-session'
import { useToast } from './Toast'

const Drafts = createContext<{ generate(source: CardSource, model: string, automatic?: boolean): void; list(): void } | null>(null)
export const useCardDrafts = () => useContext(Drafts)
export function DraftProvider({ host, task, children, changed }: { host?: HostCapabilities; task?: string; children: ReactNode; changed(): void }) {
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<CardProposal>(), [items, setItems] = useState<CardProposal[]>([])
  const [error, setError] = useState(''), [pending, setPending] = useState(false), [selected, setSelected] = useState<string[]>([])
  const generation = useRef(0)
  const notify = useToast()
  const base = { type: 'host.learning.card', task_id: task! } as const
  const enabled = task && host?.features.some(feature => feature.id === 'host.learning.card.draft' && feature.available)
  function close() { generation.current++; setOpen(false); setDraft(undefined); setItems([]); setError(''); setPending(false) }
  useEffect(() => { close() }, [task, host?.workspace_generation, host?.runtime_epoch])
  function show(value: CardProposal) {
    setDraft(value); setSelected(value.state === 'manual' ? value.selected : value.items.map(item => item.id))
    const target = `card-draft:${value.draft_id}`
    if (draft?.draft_id !== value.draft_id || draft.state !== value.state) {
      if (value.state === 'committed' && value.card_ids.length) notify({ target, message: translate('已保存 {0} 张闪卡', value.card_ids.length) })
      else if (value.state === 'ready' || value.state === 'manual') notify({ target, tone: 'info', message: translate('制卡草稿待审批') })
      else if (value.state === 'denied' || value.state === 'discarded') notify({ target, tone: 'info', message: translate('未添加闪卡') })
      else if (value.state === 'failed') notify({ target, tone: 'danger', message: translate('请核对制卡结果') })
    }
    if (value.state === 'committed') changed()
  }
  async function run(work: () => Promise<CardProposal | CardProposal[]>) {
    const token = ++generation.current
    setOpen(true); setPending(true); setError('')
    try {
      const result = await work()
      if (token !== generation.current) return
      if (Array.isArray(result)) { setItems(result); setDraft(undefined) } else show(result)
    } catch (reason) {
      if (token === generation.current) {
        setError(String(reason))
        notify({ message: translate('请核对制卡结果'), tone: 'danger' })
      }
    }
    finally { if (token === generation.current) setPending(false) }
  }
  const read = (draft_id: string) => hostRequest<CardProposal>({ ...base, action: 'draft_get', draft_id })
  const list = () => run(async () => (await hostRequest<{ items: CardProposal[] }>({ ...base, action: 'draft_list' })).items)
  const generate = (source: CardSource, model_config_id: string, automatic = false) => run(async () => {
    if (!host || !model_config_id) throw new Error(translate("请先选择可用模型，再生成闪卡。"))
    const receipt = await studyWrite<{ draft_id: string }>({ ...base, action: 'draft', ...studyKey(host), model_config_id, count: 3, source_refs: [source], automatic })
    return read(receipt.draft_id)
  })
  const waiting = draft?.state === 'generating' || draft?.state === 'evaluating'
  useEffect(() => {
    if (!draft || !waiting || pending || error) return
    const timer = setTimeout(() => void run(() => read(draft.draft_id)), 750)
    return () => clearTimeout(timer)
  }, [draft, pending, waiting, error])
  function decide(approve: boolean) {
    if (!draft || !host || pending) return
    const identity = { ...base, ...studyKey(host), draft_id: draft.draft_id, expected_revision: draft.revision }
    void run(() => studyWrite<CardProposal>(approve ? { ...identity, action: 'commit', approval_id: draft.approval_id, selected_ids: selected } : { ...identity, action: 'discard' }))
  }
  return <Drafts.Provider value={enabled ? { generate, list } : null}>{children}
    {enabled && open && <AgentDialog title={translate("模型制卡审批")} close={close}><div className="flash-library">
      {error && <p role="alert">{error}<button onClick={list}>{translate("刷新草案")}</button></p>}
      {!draft && !error && (pending ? translate("正在读取制卡任务…") : items.length ? items.map(item => <article key={item.draft_id}>
        <button onClick={() => run(() => read(item.draft_id))}>{item.items[0] ? <InlineMarkup text={item.items[0].front} /> : item.reason || translate("生成中")} · {item.model}</button></article>) : translate("暂无待处理草案"))}
      {draft && <><p>{draft.model} · {draft.mode === 'assisted' ? translate("辅助审批") : translate("人工审批")} {translate("· 版本")} {draft.revision}</p>
        {waiting && <GenerationPreview label={draft.state === 'generating' ? translate("正在生成闪卡…") : translate("正在进行辅助审批…")} />}
        {draft.reason && <p>{draft.reason}</p>}
        {draft.state === 'committed' ? <p role="status">{translate("已加入卡片库 ·")} {draft.card_ids.length} {translate("张")}</p> : draft.state === 'denied' || draft.state === 'discarded' ? <p>{translate("已拒绝，未写入卡片。")}</p> : <>
          {draft.items.map(item => <article key={item.id}><label><input type="checkbox" checked={selected.includes(item.id)} disabled={pending || draft.state !== 'ready'} onChange={event => setSelected(event.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} /> <b><InlineMarkup text={item.front} /></b></label><p><InlineMarkup text={item.back} /></p></article>)}
          <div className="inline-actions"><button disabled={pending} onClick={() => decide(false)}>{translate("拒绝并放弃")}</button>
            {['ready','manual'].includes(draft.state) && <button className="primary" disabled={pending || !selected.length} onClick={() => decide(true)}>{draft.mode === 'assisted' && draft.state === 'ready' ? translate("提交辅助审批") : translate("批准并加入")} · {selected.length} {translate("张")}</button>}</div>
        </>}
      </>}
    </div></AgentDialog>}
  </Drafts.Provider>
}
