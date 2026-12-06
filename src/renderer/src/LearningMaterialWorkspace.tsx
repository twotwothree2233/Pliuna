import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { LearningMaterial, LearningMaterialFocus, LearningMaterialPage } from '../../shared/learning-presentation'
import type { LearningSource } from '../../shared/types'
import { materialHelpPurposes, type GuidanceState, type MaterialHelpPurpose } from '../../shared/learning-guidance'
import { renderContentMarkup } from '../../shared/formatted-content'
import { hostRequest } from './ModelSettings'
import { useWorkspaceContentVisible } from './WorkspaceLayout'
import { learningBlockAnchor, LearningPresentation, useLearningFragment } from './LearningPresentation'
import { LearningHelp } from './LearningHelp'
import type { ReadingAnchor } from '../../shared/learning-practice'
import { MaterialExerciseBlock, type SelectedExercise } from './MaterialExercise'
import { LearningContinuityPanel } from './LearningContinuity'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'

export type MaterialLocation = { requestId?: string; documentId?: string; blockId?: string; questionRevision?: number }

export function LearningMaterialWorkspace({ taskId, cursor, active, writable, modelId, target, onAsk, onAnswer }: {
  taskId: string; cursor?: number; active: boolean; writable: boolean; modelId: string; target?: MaterialLocation
  onAsk?(focus: LearningMaterialFocus, label: string): void
  onAnswer?(selected: SelectedExercise): void
}) {
  const [page, setPage] = useState<LearningMaterialPage>({ materials: [], next_before: null })
  const [previous, setPrevious] = useState<LearningMaterial[]>([])
  const [older, setOlder] = useState<number | null>()
  const [located, setLocated] = useState<LearningMaterial>()
  const [retry, setRetry] = useState(0), [failed, setFailed] = useState(false)
  const scroll = useRef<HTMLDivElement>(null), lastTarget = useRef<MaterialLocation>(undefined)
  const paneVisible = useWorkspaceContentVisible(), visible = active && paneVisible
  const [restored, setRestored] = useState<MaterialLocation>(), [navigation, setNavigation] = useState<MaterialLocation>()
  const effective = navigation ?? target ?? restored
  const readingSaved = useRef<string | undefined>(undefined), positionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    let live = true
    void hostRequest<ReadingAnchor | null>({ type: 'host.learning.reading', task_id: taskId, action: 'view' }).then(anchor => {
      if (live && anchor) { readingSaved.current = `${anchor.document_id}:${anchor.block_id}`; setRestored({ documentId: anchor.document_id, blockId: anchor.block_id }) }
    }, () => undefined)
    return () => { live = false; clearTimeout(positionTimer.current) }
  }, [taskId])
  useEffect(() => setNavigation(undefined), [target])
  function rememberReading() {
    if (!visible || !writable) return
    clearTimeout(positionTimer.current)
    positionTimer.current = setTimeout(() => {
      const area = scroll.current
      if (!area || !area.getClientRects().length) return
      const bounds = area.getBoundingClientRect()
      const first = [...area.querySelectorAll<HTMLElement>('[data-learning-block]')].find(node => {
        const rect = node.getBoundingClientRect(); return rect.bottom > bounds.top + 12 && rect.top < bounds.bottom
      })
      const block_id = first?.dataset.learningBlock, document_id = first?.closest<HTMLElement>('[data-material-id]')?.dataset.materialId
      if (!block_id || !document_id || readingSaved.current === `${document_id}:${block_id}`) return
      const key = `${document_id}:${block_id}`
      void hostRequest({ type: 'host.learning.reading', task_id: taskId, action: 'save', anchor: { document_id, block_id } }).then(() => { readingSaved.current = key }, () => undefined)
    }, 450)
  }
  useEffect(() => {
    let live = true
    const read = () => hostRequest<LearningMaterialPage>({ type: 'host.learning.materials', task_id: taskId }).then(value => {
      if (live) { setPage(value); setFailed(false) }
    }, () => { if (live) setFailed(true) })
    void read()
    const timer = setInterval(() => void read(), 2500)
    return () => { live = false; clearInterval(timer) }
  }, [taskId, cursor, retry])
  useEffect(() => {
    if (!effective?.requestId && !effective?.documentId) return
    let live = true
    void hostRequest<LearningMaterialPage>({ type: 'host.learning.materials', task_id: taskId, ...(effective.documentId ? { material_id: effective.documentId } : { request_id: effective.requestId }) }).then(value => {
      if (live) setLocated(value.materials.find(material => !effective.documentId || material.document_id === effective.documentId))
    }, () => { /* Keep the current reading position when a receipt is no longer accessible. */ })
    return () => { live = false }
  }, [taskId, effective, cursor])
  const materials = [...new Map([...previous, ...(located ? [located] : []), ...page.materials].map(item => [item.document_id, item])).values()]
  useLayoutEffect(() => {
    if (!visible || !effective || lastTarget.current === effective) return
    const document = materials.find(item => effective.documentId ? item.document_id === effective.documentId : item.request_id === effective.requestId) ?? (effective.requestId ? located : undefined)
    if (!document) return
    const node = scroll.current?.querySelector<HTMLElement>(`[data-material-id="${CSS.escape(document.document_id)}"]`)
    if (!node || effective.blockId) return
    lastTarget.current = effective
    node.scrollIntoView({ block: 'start' }); node.focus({ preventScroll: true })
  }, [effective, visible, materials])
  async function loadOlder() {
    const edge = older === undefined ? page.next_before : older
    if (edge === null) return
    try {
      const next = await hostRequest<LearningMaterialPage>({ type: 'host.learning.materials', task_id: taskId, before: edge })
      setPrevious(value => [...value, ...next.materials]); setOlder(next.next_before)
    } catch { setFailed(true) }
  }
  return <div className="workspace-scroll learning-scroll" role="tabpanel" id="learning-panel" aria-labelledby="tab-learning" ref={scroll} onScroll={rememberReading} hidden={!active}>
    <div className="learning-reading material-reading" aria-label="学习材料">
      {materials.length > 1 && <nav className="content-directory" aria-label="学习材料目录">
        <label htmlFor="material-location">学习材料</label><select id="material-location" value="" onChange={event => {
          const node = scroll.current?.querySelector<HTMLElement>(`[data-material-id="${CSS.escape(event.target.value)}"]`)
          node?.scrollIntoView({ block: 'start' }); node?.focus({ preventScroll: true })
        }}><option value="" disabled>定位到材料…</option>{materials.map(material => <option key={material.document_id} value={material.document_id}>{material.title}</option>)}</select>
      </nav>}
      {materials.map(material => <MaterialDocument key={material.document_id} material={material} taskId={taskId} cursor={cursor} modelId={modelId} writable={writable} onAsk={onAsk} onAnswer={onAnswer}
        blockTarget={visible && effective?.documentId === material.document_id ? effective : undefined} />)}
      {materials.length > 0 && <LearningContinuityPanel taskId={taskId} enabled={writable} revision={cursor} locate={point => {
        const q = point.material_question
        setNavigation(q ? { documentId: q.document_id, blockId: q.block_id, questionRevision: q.question_revision } : { requestId: point.origin_request_id })
      }} />}
      {(older === undefined ? page.next_before : older) !== null && <button type="button" onClick={() => void loadOlder()}>更早的学习材料</button>}
      {failed && materials.length > 0 && <button type="button" onClick={() => setRetry(x => x + 1)}>重新读取学习材料</button>}
    </div>
  </div>
}

const jump = (node?: HTMLElement | null) => { node?.scrollIntoView({ block: 'start' }); node?.focus({ preventScroll: true }) }

class ReadingPosition extends Component<{ version: string; children: ReactNode }> {
  private root = { current: null as HTMLDivElement | null }
  getSnapshotBeforeUpdate(previous: Readonly<typeof this.props>) {
    const root = this.root.current, scroll = root?.closest<HTMLElement>('.workspace-scroll')
    if (!root || !scroll || previous.version === this.props.version || !root.getClientRects().length) return null
    const viewport = scroll.getBoundingClientRect(), blocks = [...root.querySelectorAll<HTMLElement>('[data-learning-block]')]
    const anchor = blocks.find(node => node.getBoundingClientRect().bottom > viewport.top && node.getBoundingClientRect().top < viewport.bottom)
    const focused = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement : undefined
    return { scroll, anchor, top: anchor?.getBoundingClientRect().top, focused, backup: focused?.closest<HTMLElement>('[data-learning-block]') }
  }
  componentDidUpdate(_previous: Readonly<typeof this.props>, _state: unknown, snapshot: ReturnType<ReadingPosition['getSnapshotBeforeUpdate']>) {
    if (!snapshot) return
    const { anchor, top, scroll, focused, backup } = snapshot
    if (anchor?.isConnected && top !== undefined) scroll.scrollTop += anchor.getBoundingClientRect().top - top
    if (focused && !focused.isConnected && document.activeElement === document.body) backup?.focus({ preventScroll: true })
  }
  render() { return <div ref={this.root}>{this.props.children}</div> }
}

function MaterialDocument({ material, taskId, cursor, modelId, writable, onAsk, onAnswer, blockTarget }: { material: LearningMaterial; taskId: string; cursor?: number; modelId: string; writable: boolean;
  onAsk?(focus: LearningMaterialFocus, label: string): void; onAnswer?(selected: SelectedExercise): void; blockTarget?: MaterialLocation }) {
  const owner = { material_id: material.document_id }
  const fragment = useLearningFragment(taskId, owner, true, cursor)
  const [source, setSource] = useState<{ key: string; value?: LearningSource; unavailable?: boolean }>()
  const sourcePanel = useRef<HTMLElement>(null), sourceOrigin = useRef<{ trigger: HTMLElement; block: HTMLElement | null }>(null), lastBlockTarget = useRef<MaterialLocation>(undefined)
  const openSource = useCallback((key: string, trigger: HTMLElement) => {
    sourceOrigin.current = { trigger, block: trigger.closest<HTMLElement>('[data-learning-block]') }
    setSource({ key })
    void hostRequest<LearningSource>({ type: 'host.learning.material.source', task_id: taskId, material_id: material.document_id, source_key: key }).then(
      value => setSource(current => current?.key === key ? { key, value } : current),
      () => setSource(current => current?.key === key ? { key, unavailable: true } : current),
    )
  }, [taskId, material.document_id])
  useLayoutEffect(() => { if (source?.key) jump(sourcePanel.current) }, [source?.key])
  useLayoutEffect(() => {
    if (!blockTarget?.blockId || blockTarget === lastBlockTarget.current || !fragment) return
    const block = document.getElementById(learningBlockAnchor(taskId, material.document_id, blockTarget.blockId))
    if (block) { lastBlockTarget.current = blockTarget; jump(block) }
  }, [blockTarget, fragment, material.document_id, taskId])
  useEffect(() => { if (!fragment) setSource(undefined) }, [fragment])
  const headings = fragment?.blocks.filter(block => block.title || /^#{1,6} +/m.test(block.kind === 'markdown' ? block.fallback : '')) ?? []
  return <article className="material-document" data-material-id={material.document_id} tabIndex={-1}>
    <h2>{material.title}</h2>
    {headings.length > 1 && <nav className="content-directory" aria-label="章节目录"><label>章节 <select value="" onChange={event => jump(document.getElementById(learningBlockAnchor(taskId, material.document_id, event.target.value)))}>
      <option value="" disabled>定位到章节…</option>{headings.map(block => <option key={block.id} value={block.id}>{block.title ?? block.locator}</option>)}
    </select></label></nav>}
    {fragment && <ReadingPosition version={fragment.version}><LearningPresentation fragment={fragment} taskId={taskId} owner={owner} sources={material.sources} onSource={openSource}
      afterBlock={block => {
        const focus = { document_id: material.document_id, version: fragment.version, block_id: block.id }, label = block.title ?? block.locator ?? '这段'
        if (block.kind === 'exercise') return <MaterialExerciseBlock key={block.revision} task={taskId} question={{ document_id: material.document_id, block_id: block.id, question_revision: block.revision }}
          active={writable} modelId={modelId} cursor={cursor} onAnswer={onAnswer} selectedRevision={blockTarget?.blockId === block.id ? blockTarget.questionRevision : undefined} />
        return <>{onAsk && <button type="button" className="material-follow-up" aria-label={`追问：${label}`} onClick={() => onAsk(focus, label)}>追问这段</button>}
          {block.kind !== 'prediction' && <MaterialExtras key={block.revision} taskId={taskId} modelId={modelId} focus={focus} />}</>
      }} /></ReadingPosition>}
    {source && fragment && <section className="notice" ref={sourcePanel} tabIndex={-1} aria-label="引用原文"><button type="button" onClick={() => {
      setSource(undefined); const origin = sourceOrigin.current; jump(origin?.trigger.isConnected ? origin.trigger : origin?.block)
    }}>返回正文</button>
      {source.unavailable ? <p role="status">引用来源已不可用。</p> : source.value ? <><blockquote>{source.value.text}</blockquote>
        {source.value.original_pdf && <MaterialBinaryPreview name={source.value.label} mime="application/pdf" taskId={taskId}
          resourceId={source.value.original_pdf.resource_id} expectedVersion={source.value.original_pdf.version}
          byteLength={source.value.original_pdf.byte_length} initialPage={source.value.original_pdf.page} />}</> : <p role="status">正在读取引用…</p>}
    </section>}
    {material.learning_object_id && <LearningHelp taskId={taskId} modelId={modelId} objectId={material.learning_object_id} revision={cursor} />}
  </article>
}

const extraLabels: Record<MaterialHelpPurpose, string> = { explanation: '补充解释', source: '出处说明', representation: '换种看法' }
function MaterialExtras({ taskId, modelId, focus }: { taskId: string; modelId: string; focus: LearningMaterialFocus }) {
  const [expanded, setExpanded] = useState(false), [pending, setPending] = useState<MaterialHelpPurpose | null>(null)
  const [state, setState] = useState<GuidanceState | null>(), [unavailable, setUnavailable] = useState(false)
  const { document_id, version, block_id } = focus
  const owner = { object_id: state?.id ?? '', purpose: 'representation' as const, candidate_id: state?.help.representation?.candidate_id }
  const fragment = useLearningFragment(taskId, owner, expanded && state?.help.representation?.state === 'opened')
  useEffect(() => {
    if (!expanded) return
    let live = true, timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const next = await hostRequest<GuidanceState | null>({ type: 'host.learning.material.help', task_id: taskId, focus: { document_id, version, block_id } })
        if (live) { setState(next); setUnavailable(false) }
      } catch { if (live) { setState(undefined); setUnavailable(true) } }
      if (live) timer = setTimeout(refresh, 2200)
    }
    void refresh()
    return () => { live = false; clearTimeout(timer) }
  }, [expanded, taskId, document_id, version, block_id])
  async function open(purpose: MaterialHelpPurpose) {
    setPending(purpose)
    const candidate = state?.help[purpose]
    try { setState(await hostRequest<GuidanceState | null>({ type: 'host.learning.material.help', task_id: taskId, focus, purpose, model_config_id: modelId,
      ...(candidate?.candidate_id && candidate.state === 'ready' ? { candidate_id: candidate.candidate_id } : { operation_key: crypto.randomUUID() }) })) }
    catch { setState(undefined); setUnavailable(true) }
    finally { setPending(null) }
  }
  return <details className="material-extras" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}><summary>补充材料</summary>
    {expanded && (unavailable ? <p role="status">这段的补充材料暂不可用。</p> : <>
      <div className="inline-actions">{materialHelpPurposes.map(purpose => {
        const status = state?.help[purpose]?.state
        return <button key={purpose} type="button" disabled={!!pending || !modelId || ['opened', 'preparing', 'locked'].includes(status ?? '')} onClick={() => void open(purpose)}>
          {extraLabels[purpose]}{status === 'preparing' ? ' · 准备中' : status === 'ready' ? ' · 已备好' : status === 'failed' ? ' · 准备失败' : ''}
        </button>
      })}</div>
      {materialHelpPurposes.map(purpose => {
        const item = state?.help[purpose]
        if (item?.state !== 'opened') return null
        if (purpose === 'representation' && fragment && state) return <LearningPresentation key={purpose} taskId={taskId} owner={owner} fragment={fragment} />
        return <div key={purpose} className="formatted-content" aria-label={extraLabels[purpose]} dangerouslySetInnerHTML={{ __html: renderContentMarkup(item.text ?? '') }} />
      })}
    </>)}
  </details>
}
