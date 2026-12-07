import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { LearningMaterial, LearningFragment, LearningFragmentRef, LearningMaterialFocus, LearningMaterialPage } from '../../shared/learning-presentation'
import type { LearningSource } from '../../shared/types'
import { materialHelpPurposes, type GuidanceState, type MaterialHelpPurpose } from '../../shared/learning-guidance'
import { parseContentMarkup, renderContentMarkup, structuredTitleKey } from '../../shared/formatted-content'
import { hostRequest } from './ModelSettings'
import { useWorkspaceContentVisible } from './WorkspaceLayout'
import { learningBlockAnchor, learningSectionAnchor, LearningPresentation, useLearningFragment } from './LearningPresentation'
import { LearningHelp } from './LearningHelp'
import type { ReadingAnchor } from '../../shared/learning-practice'
import { MaterialExerciseBlock, type SelectedExercise } from './MaterialExercise'
import { LearningContinuityPanel } from './LearningContinuity'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { WorkspaceIcon } from './WorkspaceIcon'

export type MaterialLocation = { requestId?: string; documentId?: string; version?: string; blockId?: string; sectionKey?: string; questionRevision?: number; passive?: boolean }

export function LearningMaterialWorkspace({ taskId, cursor, active, writable, modelId, target, onAsk, onAnswer, onMaterial }: {
  taskId: string; cursor?: number; active: boolean; writable: boolean; modelId: string; target?: MaterialLocation
  onAsk?(focus: LearningMaterialFocus, label: string): void
  onAnswer?(selected: SelectedExercise): void
  onMaterial?(material?: LearningFragmentRef): void
}) {
  const [catalog, setCatalog] = useState<LearningMaterialPage>(), [pages, setPages] = useState(1)
  const [located, setLocated] = useState<{ key: string; material?: LearningMaterial }>()
  const [retry, setRetry] = useState(0), [failed, setFailed] = useState(false), [loadingOlder, setLoadingOlder] = useState(false)
  const [location, setLocation] = useState<MaterialLocation>(target ?? {}), [ready, setReady] = useState(false)
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const scroll = useRef<HTMLDivElement>(null), lastTarget = useRef<MaterialLocation>(undefined)
  const paneVisible = useWorkspaceContentVisible(), visible = active && paneVisible
  const reading = useRef(new Map<string, MaterialLocation>()), saved = useRef<string | undefined>(undefined)
  const positionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastJump = useRef(0)
  const targetKey = location.documentId ? `document:${location.documentId}` : location.requestId ? `request:${location.requestId}` : ''
  const pageMaterial = catalog?.materials.find(item => location.documentId ? item.document_id === location.documentId : location.requestId && item.request_id === location.requestId)
  const material = targetKey ? located?.key === targetKey ? pageMaterial && located.material ? pageMaterial : located.material : pageMaterial : catalog?.materials[0]
  const materials = [...new Map([...(catalog?.materials ?? []), ...(material && !pageMaterial && targetKey ? [material] : [])].map(entry => [entry.document_id, entry])).values()]
  const documentId = ready ? material?.document_id : undefined
  const fragment = useLearningFragment(taskId, { material_id: documentId ?? '' }, !!documentId, cursor, location.version)
  const historical = !!(location.version && material && location.version !== material.version)
  const parsed = useMemo(() => projectMaterial(fragment, material?.sources), [fragment, material?.sources])

  useEffect(() => {
    let live = true
    void hostRequest<ReadingAnchor | null>({ type: 'host.learning.reading', task_id: taskId, action: 'view' }).then(anchor => {
      if (!live || !anchor) return
      const restored = { documentId: anchor.document_id, blockId: anchor.block_id, sectionKey: anchor.section_key }
      reading.current.set(anchor.document_id, restored)
      saved.current = JSON.stringify(anchor)
      setLocation(current => current.documentId || current.requestId ? current : { ...restored, passive: true })
    }, () => undefined).finally(() => { if (live) setReady(true) })
    return () => { live = false; clearTimeout(positionTimer.current) }
  }, [taskId])
  useEffect(() => {
    if (target) { clearTimeout(positionTimer.current); setLocation(target) }
  }, [target])
  // Keep the first accepted default selected as other requests publish.
  useEffect(() => {
    if (documentId && !targetKey) setLocation(current => current.documentId || current.requestId ? current : { documentId, passive: true })
  }, [documentId, targetKey])
  const selectedVersion = documentId && (fragment?.version ?? material?.version)
  useLayoutEffect(() => {
    onMaterial?.(documentId && selectedVersion ? { document_id: documentId, version: selectedVersion } : undefined)
    return () => onMaterial?.()
  }, [documentId, selectedVersion, onMaterial])

  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const materials: LearningMaterial[] = []
        let next_before: number | null = null
        for (let i = 0; i < pages; i++) {
          const result: LearningMaterialPage = await hostRequest({ type: 'host.learning.materials', task_id: taskId, ...(next_before === null ? {} : { before: next_before }) })
          if (!live) return
          materials.push(...result.materials); next_before = result.next_before
          if (next_before === null) break
        }
        setCatalog(previous => JSON.stringify(previous) === JSON.stringify({ materials, next_before }) ? previous : { materials, next_before })
        setFailed(false)
      } catch { if (live) setFailed(true) }
      if (live) { setLoadingOlder(false); timer = setTimeout(refresh, 2500) }
    }
    void refresh()
    return () => { live = false; clearTimeout(timer) }
  }, [taskId, cursor, retry, pages])
  const lookupDocument = location.documentId, lookupRequest = location.requestId
  useEffect(() => {
    if (!targetKey) return
    let live = true, timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const page = await hostRequest<LearningMaterialPage>({ type: 'host.learning.materials', task_id: taskId, ...(lookupDocument ? { material_id: lookupDocument } : { request_id: lookupRequest! }) })
        if (live) setLocated(previous => previous?.key === targetKey && JSON.stringify(previous.material) === JSON.stringify(page.materials[0]) ? previous : { key: targetKey, material: page.materials[0] })
      } catch { /* The catalog may still be available. */ }
      if (live) timer = setTimeout(refresh, 2500)
    }
    void refresh()
    return () => { live = false; clearTimeout(timer) }
  }, [taskId, targetKey, lookupDocument, lookupRequest, cursor, retry])
  const unavailable = !!(ready && targetKey && located?.key === targetKey && !located.material)
  useEffect(() => { if (unavailable) setDirectoryOpen(true) }, [unavailable])

  function savePosition(next: MaterialLocation) {
    if (!next.documentId) return
    reading.current.set(next.documentId, next)
    if (!writable) return
    const anchor: ReadingAnchor = { document_id: next.documentId, ...(next.blockId ? { block_id: next.blockId } : {}),
      ...(next.blockId && next.sectionKey && next.sectionKey.length <= 1000 ? { section_key: next.sectionKey } : {}) }
    const identity = JSON.stringify(anchor)
    if (saved.current === identity) return
    saved.current = identity
    void hostRequest({ type: 'host.learning.reading', task_id: taskId, action: 'save', anchor }).catch(() => { if (saved.current === identity) saved.current = undefined })
  }
  function rememberReading() {
    if (!visible || !documentId || lastTarget.current !== location || performance.now() - lastJump.current < 350) return
    clearTimeout(positionTimer.current)
    positionTimer.current = setTimeout(() => {
      const area = scroll.current
      if (!area || !area.getClientRects().length) return
      const top = area.getBoundingClientRect().top + 16
      const nodes = [...area.querySelectorAll<HTMLElement>('[data-learning-block]')]
      const block = nodes.find(node => node.getBoundingClientRect().bottom > top)
      const headings = [...(block?.querySelectorAll<HTMLElement>('[data-learning-section]') ?? [])].filter(node => node.getClientRects().length)
      const heading = headings.filter(node => node.getBoundingClientRect().top <= top + 12).at(-1)
      savePosition({ documentId, blockId: block?.dataset.learningBlock, sectionKey: heading?.dataset.learningSection })
    }, 450)
  }
  const choose = (next: MaterialLocation) => {
    clearTimeout(positionTimer.current)
    setLocation({ ...next, passive: false })
    setDirectoryOpen(false)
  }
  useLayoutEffect(() => {
    if (!visible || !documentId || !fragment || lastTarget.current === location) return
    const area = scroll.current
    const { blockId, sectionKey, questionRevision } = location.blockId ? location : reading.current.get(documentId) ?? location
    const block = blockId && document.getElementById(learningBlockAnchor(taskId, documentId, blockId))
    const heading = blockId && sectionKey && document.getElementById(learningSectionAnchor(taskId, documentId, blockId, sectionKey))
    const article = area?.querySelector<HTMLElement>('[data-material-id]')
    if (!article) return
    lastTarget.current = location
    if (heading) { const details = heading.closest('details'); if (details) details.open = true }
    const next = heading || block || article
    if (location.documentId || location.requestId) {
      lastJump.current = performance.now()
      if (location.passive) next.scrollIntoView({ block: 'start' }); else jump(next)
      savePosition({ documentId, blockId: block ? blockId : undefined, sectionKey: heading ? sectionKey : undefined, questionRevision: block ? questionRevision : undefined })
    }
    else if (area) area.scrollTop = 0
  }, [visible, documentId, fragment, taskId, location])
  const toggle = useRef<HTMLButtonElement>(null)
  return <div className="material-workspace" role="tabpanel" id="learning-panel" aria-labelledby="tab-learning" hidden={!active}>
    <div className="material-layout" data-directory-open={directoryOpen}>
      <button ref={toggle} type="button" className="material-directory-toggle" aria-expanded={directoryOpen} aria-controls="learning-material-directory" onClick={() => setDirectoryOpen(value => !value)}><WorkspaceIcon name="doc" />目录</button>
      <nav id="learning-material-directory" className="material-directory" aria-label="学习材料目录" onKeyDown={event => {
        if (event.key === 'Escape' && directoryOpen) { setDirectoryOpen(false); toggle.current?.focus() }
      }}>
        <ul>{materials.map(entry => {
          const selected = entry.document_id === documentId
          return <li key={entry.document_id}><button type="button" className="material-directory-item" data-material-entry={entry.document_id} aria-current={selected ? 'page' : undefined}
            onClick={() => choose({ ...(reading.current.get(entry.document_id) ?? {}), documentId: entry.document_id })}>{entry.title}</button>
            {selected && parsed.sections.length > 0 && <ul className="material-directory-sections" aria-label="章节">{parsed.sections.map(section =>
              <li key={section.id} style={{ paddingInlineStart: `${Math.min(3, Math.max(0, section.depth - 2)) * .55}rem` }}><button type="button" className="material-directory-item" onClick={() => choose({ documentId, blockId: section.blockId, sectionKey: section.key })}>{section.title}</button></li>)}</ul>}
          </li>
        })}</ul>
        {catalog?.next_before != null && <button type="button" disabled={loadingOlder} onClick={() => { setLoadingOlder(true); setPages(value => value + 1) }}>更早的学习材料</button>}
        {failed && <button type="button" onClick={() => setRetry(x => x + 1)}>重新读取学习材料</button>}
      </nav>
      <div className="workspace-scroll learning-scroll" ref={scroll} onScroll={rememberReading}>
        <div className="learning-reading material-reading" aria-label="学习材料">
          {documentId && material ? <MaterialDocument key={documentId} material={material} fragment={fragment} markup={parsed.markup} taskId={taskId} cursor={cursor} modelId={modelId} writable={writable && !historical} onAsk={historical ? undefined : onAsk} onAnswer={historical ? undefined : onAnswer} blockTarget={location} />
            : unavailable && <p role="status">这份材料已不可用。请从目录选择其他材料。</p>}
          {materials.length > 0 && <LearningContinuityPanel taskId={taskId} enabled={writable} revision={cursor} locate={point => {
            const q = point.material_question
            choose(q ? { documentId: q.document_id, blockId: q.block_id, questionRevision: q.question_revision } : { requestId: point.origin_request_id })
          }} />}
        </div>
      </div>
    </div>
  </div>
}

function projectMaterial(fragment: LearningFragment | null, sources?: LearningMaterial['sources']) {
  const sections: { id: string; blockId: string; title: string; depth: number; key?: string }[] = []
  const markup = new Map<string, ReturnType<typeof parseContentMarkup>>()
  for (const block of fragment?.blocks ?? []) {
    if (block.title) sections.push({ id: block.id, blockId: block.id, title: block.title, depth: 2, key: structuredTitleKey })
    if (block.kind !== 'markdown') continue
    const parsed = parseContentMarkup(block.fallback, { sources })
    markup.set(block.id, parsed)
    for (const heading of parsed.headings) sections.push({ id: `${block.id}:${heading.key}`, blockId: block.id, title: heading.title, depth: heading.depth, key: heading.key })
  }
  return { sections, markup }
}

const jump = (node?: HTMLElement | null) => { node?.scrollIntoView({ block: 'start' }); node?.focus({ preventScroll: true }) }

class ReadingPosition extends Component<{ version: string; children: ReactNode }> {
  private root = { current: null as HTMLDivElement | null }
  getSnapshotBeforeUpdate(previous: Readonly<typeof this.props>) {
    const root = this.root.current, scroll = root?.closest<HTMLElement>('.workspace-scroll')
    if (!root || !scroll || previous.version === this.props.version || !root.getClientRects().length) return null
    const viewport = scroll.getBoundingClientRect(), blocks = [...root.querySelectorAll<HTMLElement>('[data-learning-block]')]
    const block = blocks.find(node => node.getBoundingClientRect().bottom > viewport.top && node.getBoundingClientRect().top < viewport.bottom)
    const section = [...(block?.querySelectorAll<HTMLElement>('[data-learning-section]') ?? [])].filter(node => node.getClientRects().length && node.getBoundingClientRect().top <= viewport.top + 20).at(-1)
    const anchor = section ?? block
    const focused = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement : undefined
    return { scroll, anchor, top: anchor?.getBoundingClientRect().top, block, blockTop: block?.getBoundingClientRect().top, focused, backup: focused?.closest<HTMLElement>('[data-learning-block]') }
  }
  componentDidUpdate(_previous: Readonly<typeof this.props>, _state: unknown, snapshot: ReturnType<ReadingPosition['getSnapshotBeforeUpdate']>) {
    if (!snapshot) return
    const { anchor, top, block, blockTop, scroll, focused, backup } = snapshot
    const current = (node?: HTMLElement) => node?.isConnected ? node : node?.id ? document.getElementById(node.id) : null
    const savedAnchor = current(anchor), savedBlock = current(block)
    if (savedAnchor && top !== undefined) scroll.scrollTop += savedAnchor.getBoundingClientRect().top - top
    else if (savedBlock && blockTop !== undefined) scroll.scrollTop += savedBlock.getBoundingClientRect().top - blockTop
    else if (block) scroll.scrollTop = 0
    if (focused && !focused.isConnected && document.activeElement === document.body) (current(focused) ?? current(backup ?? undefined))?.focus({ preventScroll: true })
  }
  render() { return <div ref={this.root}>{this.props.children}</div> }
}

function MaterialDocument({ material, fragment, markup, taskId, cursor, modelId, writable, onAsk, onAnswer, blockTarget }: { material: LearningMaterial; fragment: LearningFragment | null; markup: ReadonlyMap<string, ReturnType<typeof parseContentMarkup>>; taskId: string; cursor?: number; modelId: string; writable: boolean;
  onAsk?(focus: LearningMaterialFocus, label: string): void; onAnswer?(selected: SelectedExercise): void; blockTarget?: MaterialLocation }) {
  const owner = { material_id: material.document_id }
  const [source, setSource] = useState<{ key: string; value?: LearningSource; unavailable?: boolean }>()
  const sourcePanel = useRef<HTMLElement>(null), sourceOrigin = useRef<{ trigger: HTMLElement; block: HTMLElement | null }>(null)
  const openSource = useCallback((key: string, trigger: HTMLElement) => {
    sourceOrigin.current = { trigger, block: trigger.closest<HTMLElement>('[data-learning-block]') }
    setSource({ key })
    void hostRequest<LearningSource>({ type: 'host.learning.material.source', task_id: taskId, material_id: material.document_id, source_key: key }).then(
      value => setSource(current => current?.key === key ? { key, value } : current),
      () => setSource(current => current?.key === key ? { key, unavailable: true } : current),
    )
  }, [taskId, material.document_id])
  useLayoutEffect(() => { if (source?.key) jump(sourcePanel.current) }, [source?.key])
  useEffect(() => { setSource(undefined) }, [fragment?.version])
  return <article className="material-document" data-material-id={material.document_id} tabIndex={-1}>
    <h2>{material.title}</h2>
    {fragment && <ReadingPosition version={`${fragment.version}:${fragment.blocks.map(block => block.id).join(',')}`}><LearningPresentation fragment={fragment} taskId={taskId} owner={owner} sources={material.sources} onSource={openSource} markup={markup}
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
