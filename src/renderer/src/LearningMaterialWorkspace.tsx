import { translate, useLanguage } from './i18n'
import { usePageMotion } from './page-motion'
import { InlineMarkup } from './InlineMarkup'
import { Component, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { StudyContext } from './StudyWorkspace'
import { AnnotationPanel, inkOptions, type HighlightActions } from './AnnotationPanel'
import { SelectionToolbar } from './SelectionToolbar'
import { useWorkspaceMenu } from './WorkspaceMenu'
import { AgentDialog, DialogFocus } from './Dialog'
import { studyKey, studyWrite } from './study-session'
import { useCardDrafts } from './CardDrafts'
import { articleText, bindRightDrag, menuBlocks, highlightRanges, locatePassage, selectedText } from './annotation-ranges'
import { anchorFor } from '../../shared/annotations'
import { noteQuote } from '../../shared/note-citations'
import type { LearningMaterial, LearningFragment, LearningFragmentRef, LearningMaterialFocus, LearningMaterialPage, MaterialQuestion } from '../../shared/learning-presentation'
import type { LearningSource } from '../../shared/types'
import type { GuidanceState } from '../../shared/learning-guidance'
import { explanationMarkdown, parseContentMarkup, renderExplanationMarkup, structuredTitleKey, studySectionKey } from '../../shared/formatted-content'
import { useSectionProgress } from './use-section-progress'
import { hostRequest } from './ModelSettings'
import { useWorkspaceContentVisible } from './WorkspaceLayout'
import { useShellPreferences } from './NextShell'
import { createPortal } from 'react-dom'
import { learningBlockAnchor, learningSectionAnchor, LearningPresentation, useFragmentState } from './LearningPresentation'
import { LearningHelp } from './LearningHelp'
import type { ReadingAnchor } from '../../shared/learning-practice'
import { MaterialExerciseBlock, questionKey, type MarkQuestion, type QuizMark, type SelectedExercise } from './MaterialExercise'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { CompareReader, type CompareTarget } from './CompareReader'
import { citationLabel, citationLocation, CitationReader, CitationPreview } from './CitationPreview'
import { WorkspaceIcon } from './WorkspaceIcon'
import { GenerationPreview } from './GenerationPreview'
import { PracticeDirectory } from './PracticeDirectory'

export type MaterialLocation = { quiz?: boolean; requestId?: string; documentId?: string; version?: string; blockId?: string; selection?: LearningMaterialFocus['selection']; sectionKey?: string; questionRevision?: number; passive?: boolean; receiptId?: string; transfer?: MaterialQuestion }
type OutlineHeading = { id: string; blockId: string; key: string; title: string; depth: number }
type OutlineNode = OutlineHeading & { children: OutlineNode[] }

export function LearningMaterialWorkspace({ taskId, cursor, active, quiz, writable, modelId, target, onAsk, onAnswer, onMaterial, onDelete, onNavigate, locateRequest, onExportFeedback, empty }: {
  quiz?: boolean
  empty?: ReactNode
  taskId: string; cursor?: number; active: boolean; writable: boolean; modelId: string; target?: MaterialLocation
  onAsk?(focus: LearningMaterialFocus, label: string, prompt?: string, quote?: string): void
  onAnswer?(selected: SelectedExercise): void
  onMaterial?(material?: LearningFragmentRef): void
  onDelete?(documentId: string): void
  onNavigate(): void
  locateRequest(requestId: string): void
  onExportFeedback(answerId: string, feedbackId: string): void
}) {
  const [catalog, setCatalog] = useState<LearningMaterialPage>(), [pages, setPages] = useState(1)
  const [located, setLocated] = useState<{ key: string; material?: LearningMaterial }>()
  const [retry, setRetry] = useState(0), [failed, setFailed] = useState(false), [loadingOlder, setLoadingOlder] = useState(false)
  const [location, setLocation] = useState<MaterialLocation>(target ?? {}), [ready, setReady] = useState(false)
  useLayoutEffect(() => {
    if (active && !quiz && location.quiz) setLocation({})
  }, [active, quiz, location.quiz])
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const [directoryCollapsed, setDirectoryCollapsed] = useState(false)
  const [removal, setRemoval] = useState<LearningMaterial>()
  const [deleting, setDeleting] = useState(false), [deleteError, setDeleteError] = useState('')
  const [readingLocation, setReadingLocation] = useState<MaterialLocation>()
  const [resume, setResume] = useState<MaterialLocation>()
  const study = useContext(StudyContext)
  const draftCards = useCardDrafts()
  const publish = study?.publish
  const [quizBlock, setQuizBlock] = useState<string>()
  const [marks, setMarks] = useState<Record<string, QuizMark>>({})
  const markQuestion = useCallback<MarkQuestion>((question, mark) => {
    const key = questionKey(question)
    setMarks(previous => previous[key] === mark ? previous : { ...previous, [key]: mark })
  }, [])
  const readingTop = useRef<{ location: MaterialLocation; top: number }>(undefined)
  const scroll = useRef<HTMLDivElement>(null), lastTarget = useRef<MaterialLocation>(undefined)
  const paneVisible = useWorkspaceContentVisible(), visible = active && paneVisible
  const reading = useRef(new Map<string, MaterialLocation>()), saved = useRef<string | undefined>(undefined)
  const positionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const positionFrame = useRef(0)
  const settleUntil = useRef(0)
  const targetKey = location.documentId ? `document:${location.documentId}` : location.requestId ? `request:${location.requestId}` : ''
  const pageMaterial = catalog?.materials.find(item => location.documentId ? item.document_id === location.documentId : location.requestId && item.request_id === location.requestId)
  const material = targetKey ? located?.key === targetKey ? pageMaterial && located.material ? pageMaterial : located.material : pageMaterial : catalog?.materials[0]
  const materials = [...new Map([...(catalog?.materials ?? []), ...(material && !pageMaterial && targetKey ? [material] : [])].map(entry => [entry.document_id, entry])).values()]
  const documentId = ready && !location.transfer ? material?.document_id : undefined
  // Each new receipt waits for a fresh current fragment before locating the block it published.
  const { fragment, failed: fragmentFailed } = useFragmentState(taskId, { material_id: documentId ?? '' }, !!documentId, cursor, location.version, location.receiptId, retry)
  const historical = !!(location.version && material && location.version !== material.version)
  const language = useLanguage()
  const parsed = useMemo(() => projectMaterial(fragment, material?.sources), [fragment, material?.sources, language])
  useLayoutEffect(() => () => {
    clearTimeout(positionTimer.current)
    cancelAnimationFrame(positionFrame.current)
    settleUntil.current = 0
  }, [historical, visible, location, documentId, fragment?.version, quiz])

  useEffect(() => {
    let live = true
    void hostRequest<ReadingAnchor | null>({ type: 'host.learning.reading', task_id: taskId, action: 'view' }).then(anchor => {
      if (!live || !anchor) return
      const restored = { documentId: anchor.document_id, blockId: anchor.block_id, sectionKey: anchor.section_key }
      reading.current.set(anchor.document_id, restored)
      if (publish) setResume(restored)
      saved.current = JSON.stringify(anchor)
      setLocation(current => current.documentId || current.requestId || current.transfer ? current : { ...restored, passive: true })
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
  const selectedVersion = documentId && (location.version ?? fragment?.version ?? material?.version)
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

  function showPosition(next: MaterialLocation) {
    setReadingLocation(previous => previous?.documentId === next.documentId && previous?.blockId === next.blockId && previous?.sectionKey === next.sectionKey ? previous : next)
  }
  function savePosition(next: MaterialLocation) {
    if (!next.documentId) return
    showPosition(next)
    if (historical) return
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
    if (!visible || quiz || !documentId || lastTarget.current !== location || performance.now() < settleUntil.current) return
    clearTimeout(positionTimer.current)
    cancelAnimationFrame(positionFrame.current)
    positionFrame.current = requestAnimationFrame(() => {
      const area = scroll.current
      if (!area || !area.getClientRects().length) return
      const top = area.getBoundingClientRect().top + 16
      const headings = sections.map(node => document.getElementById(learningSectionAnchor(taskId, documentId, node.blockId, node.key)))
        .filter((node): node is HTMLElement => !!node && area.contains(node) && !!node.getClientRects().length)
      const atEnd = area.scrollTop > 0 && area.scrollTop + area.clientHeight >= area.scrollHeight - 1
      let heading = atEnd ? headings.at(-1) : headings.filter(node => node.getBoundingClientRect().top <= top + 12).at(-1)
      if (!heading && headings.length) {
        const opening = area.querySelector('[data-learning-block]')?.firstElementChild
        if (opening === headings[0] || opening?.firstElementChild === headings[0]) heading = headings[0]
      }
      const block = heading?.closest<HTMLElement>('[data-learning-block]') ?? [...area.querySelectorAll<HTMLElement>('[data-learning-block]')].find(node => node.getBoundingClientRect().bottom > top)
      const next = { documentId, blockId: block?.dataset.learningBlock, sectionKey: heading?.dataset.learningSection }
      showPosition(next)
      positionTimer.current = setTimeout(() => savePosition(next), 450)
    })
  }
  const choose = (next: MaterialLocation) => {
    onNavigate()
    clearTimeout(positionTimer.current)
    setLocation({ ...next, passive: false })
    setDirectoryOpen(false)
  }
  async function deleteMaterial() {
    if (!removal || deleting || !writable || !study?.capabilities) return
    const { document_id, version } = removal
    setDeleting(true); setDeleteError('')
    try {
      await studyWrite({ type: 'host.learning.material.delete', task_id: taskId, document_id, version, confirm: true, ...studyKey(study.capabilities) })
      reading.current.delete(document_id)
      setCatalog(previous => previous && { ...previous, materials: previous.materials.filter(entry => entry.document_id !== document_id) })
      setLocated(previous => previous?.material?.document_id === document_id ? undefined : previous)
      if (documentId === document_id) {
        const index = materials.findIndex(entry => entry.document_id === document_id)
        const next = materials[index + 1] ?? materials[index - 1]
        saved.current = undefined
        choose(next ? reading.current.get(next.document_id) ?? { documentId: next.document_id } : {})
      }
      if (resume?.documentId === document_id) setResume(undefined)
      onDelete?.(document_id)
      setRemoval(undefined)
    } catch (reason) {
      setDeleteError(reason instanceof Error ? reason.message.replace(/^[A-Z_]+: /, '') : translate('未能确认删除。请重试，或刷新列表查看结果。'))
    } finally { setDeleting(false); setRetry(value => value + 1) }
  }
  useLayoutEffect(() => {
    if (visible && location.transfer && lastTarget.current !== location && scroll.current) {
      lastTarget.current = location
      scroll.current.scrollTop = 0
      scroll.current.querySelector<HTMLElement>('[data-transfer-question]')?.focus()
      return
    }
    if (!visible || !documentId || !fragment || lastTarget.current === location) return
    const area = scroll.current
    const { blockId, sectionKey, questionRevision } = location.blockId || historical ? location : reading.current.get(documentId) ?? location
    const block = blockId && document.getElementById(learningBlockAnchor(taskId, documentId, blockId))
    const heading = blockId && sectionKey && document.getElementById(learningSectionAnchor(taskId, documentId, blockId, sectionKey))
    const article = area?.querySelector<HTMLElement>('[data-material-id]')
    if (!article) return
    lastTarget.current = location
    if (heading) { const details = heading.closest('details'); if (details) details.open = true }
    const next = heading || block || article
    if (location.documentId || location.requestId) {
      settleUntil.current = performance.now() + 350
      jump(next, !location.passive)
      if (location.selection && location.version === fragment.version) {
        const doc = articleText(article, fragment)
        const anchor = anchorFor(doc, location.selection.start, location.selection.end)
        if (anchor) locatePassage(article, highlightRanges(doc.pieces, anchor))
      }
      savePosition({ documentId, blockId: block ? blockId : undefined, sectionKey: heading ? sectionKey : undefined, questionRevision: block ? questionRevision : undefined })
    }
    else if (area) area.scrollTop = 0
  }, [visible, documentId, fragment, taskId, location, historical])
  const toggle = useRef<HTMLButtonElement>(null)
  const hasDirectory = materials.length > 0 || catalog?.next_before != null || failed
  const outlineLocation = readingLocation?.documentId === documentId ? readingLocation : location.documentId === documentId ? location : undefined
  const sections = useMemo(() => flattenSections(parsed.outline), [parsed.outline])
  const numbers = useMemo(() => {
    const result = new Map<string, string>()
    if (publish && !sections.some(node => /^(?:第.+?[章节]|\d+[.、：: )]|[一二三四五六七八九十]+、)/u.test(node.title))) {
      sections.forEach((node, index) => result.set(node.id, String(index + 1).padStart(2, '0')))
    }
    return result
  }, [sections, publish])
  useLayoutEffect(() => {
    if (!documentId || quiz || !numbers.size) return
    const numbered: HTMLElement[] = []
    for (const node of sections) {
      const heading = document.getElementById(learningSectionAnchor(taskId, documentId, node.blockId, node.key))
      if (heading && scroll.current?.contains(heading)) {
        heading.dataset.sectionNumber = numbers.get(node.id)
        numbered.push(heading)
      }
    }
    return () => { for (const heading of numbered) delete heading.dataset.sectionNumber }
  }, [taskId, documentId, sections, numbers, quiz])
  const completion = useSectionProgress(taskId, !historical && fragment?.document_id === documentId && fragment?.version === material?.version && sections.length ? fragment : null, study?.capabilities)
  const progress = completion.progress
  const activeId = outlineTrail(parsed.outline, outlineLocation).at(-1)
  const current = Math.max(publish && sections.length ? 0 : -1, sections.findIndex(node => node.id === activeId))
  const currentNode = sections[current]
  const currentKey = currentNode && studySectionKey(currentNode.blockId, currentNode.key)
  const completed = currentKey && progress?.completed_keys.includes(currentKey)
  const completionLabel = completed ? translate('重新打开') : translate('完成本节')
  const cardSource = currentNode && documentId && fragment && !historical && fragment.blocks.some(block => block.kind === 'markdown' && block.id === currentNode.blockId)
    ? { document_id: documentId, version: fragment.version, block_id: currentNode.blockId, section_key: currentNode.key } : undefined
  const [cardError, setCardError] = useState('')
  async function toggleSection(key: string) {
    setCardError('')
    const result = await completion.toggle(key)
    if (completed || !result?.completed_keys.includes(key) || !draftCards || !cardSource) return
    try {
      const prefs = await hostRequest<import('../../shared/study-home').StudyPreferences>({ type: 'host.learning.preferences', action: 'get' })
      if (prefs.auto_cards) draftCards.generate(cardSource, modelId, true)
    } catch { setCardError(translate("小节已完成，未读取到自动制卡偏好，可手动生成。")) }
  }
  const section = sections[current]?.title
  const resumeSection = resume?.documentId === documentId && !historical ? sections.find(node => node.blockId === resume?.blockId && node.key === resume?.sectionKey) : undefined
  const jumpSection = (node: OutlineHeading) => {
    setResume(undefined)
    choose({ documentId, version: location.version, receiptId: location.receiptId, blockId: node.blockId, sectionKey: node.key })
  }
  useLayoutEffect(() => {
    if (!publish || !documentId || !fragment || !material || fragment.document_id !== documentId) return
    const target = currentNode && !historical ? { document_id: documentId, version: fragment.version, block_id: currentNode.blockId, section_key: currentNode.key } : undefined
    publish({ taskId, title: material.title, fragment, historical, section, target,
      progress: progress && !completion.error ? { completed: progress.completed_keys.length, total: progress.total } : undefined })
    return () => publish(undefined)
  }, [publish, taskId, documentId, fragment, material?.title, historical, section, currentKey, progress, completion.error])
  const exercises = fragment?.blocks.filter(block => block.kind === 'exercise') ?? []
  const quizIndex = Math.max(0, exercises.findIndex(block => block.id === quizBlock))
  usePageMotion(scroll, quiz ? exercises[quizIndex]?.id ?? '' : documentId ?? '', {
    selector: quiz ? '.learning-block:not([hidden])' : '.material-document'
  })
  const statuses = exercises.map(block => documentId && marks[questionKey({ document_id: documentId, block_id: block.id, question_revision: block.revision })] || 'empty')
  const submitted = statuses.filter(status => status !== 'empty' && status !== 'selected').length
  const nextPending = statuses.findIndex((status, index) => index > quizIndex && (status === 'empty' || status === 'selected'))
  const pendingIndex = nextPending >= 0 ? nextPending : statuses.findIndex(status => status === 'empty' || status === 'selected')
  const statusLabels = { empty: translate('未作答'), selected: translate('已选未提交'), submitted: translate('已提交'), correct: translate('回答正确'), incorrect: translate('回答错误'), partial: translate('部分正确') }
  const numbersRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (quiz && document.activeElement?.closest('.study-practice-tabs,.shell-tabs')) scroll.current?.focus({ preventScroll: true })
  }, [quiz])
  useLayoutEffect(() => { setQuizBlock(undefined) }, [documentId])
  useLayoutEffect(() => {
    if (scroll.current && quiz) {
      scroll.current.scrollTop = 0
      const strip = numbersRef.current, current = strip?.children[quizIndex] as HTMLElement | undefined
      if (strip && current) strip.scrollLeft = current.offsetLeft - (strip.clientWidth - current.offsetWidth) / 2
      if (document.activeElement?.closest('.quiz-navigation') || document.activeElement === document.body) scroll.current.focus({ preventScroll: true })
    }
    else if (scroll.current && active && readingTop.current?.location === location) scroll.current.scrollTop = readingTop.current.top
  }, [quiz, quizIndex, active, exercises.length])
  return <div className="material-workspace" role="tabpanel" id="learning-panel" aria-labelledby={quiz ? 'tab-execution' : 'tab-learning'} hidden={!active && !quiz} data-quiz={quiz || undefined}>
    <div className="material-layout" data-has-directory={hasDirectory} data-directory-open={directoryOpen} data-directory-collapsed={directoryCollapsed}>
      {hasDirectory && <>
      <div className="material-directory-header">
        {!directoryCollapsed && <h2 className="material-directory-label">{translate("学习材料")}</h2>}
        <button type="button" className="material-directory-toggle material-directory-wide-toggle" aria-expanded={!directoryCollapsed}
          aria-controls="learning-material-directory" onClick={() => setDirectoryCollapsed(value => !value)}>
          <WorkspaceIcon name={directoryCollapsed ? 'doc' : 'chevron'} />{directoryCollapsed ? translate("展开目录") : translate("收起目录")}
        </button>
      </div>
      <button ref={toggle} type="button" className="material-directory-toggle material-directory-compact-toggle" aria-expanded={directoryOpen} aria-controls="learning-material-directory" onClick={() => setDirectoryOpen(value => !value)}><WorkspaceIcon name="doc" />{directoryOpen ? translate("收起目录") : translate("目录")}</button>
      <nav id="learning-material-directory" className="material-directory" aria-label={translate("学习材料目录")} onKeyDown={event => {
        if (event.key === 'Escape' && directoryOpen && toggle.current?.getClientRects().length) { setDirectoryOpen(false); toggle.current.focus() }
      }}>
        <h2 className="material-directory-label material-directory-compact-label">{translate("学习材料")}</h2>
        {materials.length > 0 && <ul className="material-directory-documents" aria-label={translate("材料列表")}>{materials.map(entry =>
          <li key={entry.document_id}><button type="button" className="material-directory-item" data-material-entry={entry.document_id} aria-current={entry.document_id === documentId ? 'page' : undefined}
            onClick={() => choose({ ...(reading.current.get(entry.document_id) ?? {}), documentId: entry.document_id })}><InlineMarkup text={entry.title} /></button>
            {writable && study?.capabilities && <button type="button" className="material-delete" title={translate('删除学习材料')} aria-label={translate('删除学习材料「{0}」', entry.title)}
              onClick={() => { setDeleteError(''); setRemoval(entry) }}><WorkspaceIcon name="trash" /></button>}
          </li>)}</ul>}
        {catalog?.next_before != null && <button type="button" className="material-directory-action" disabled={loadingOlder} onClick={() => { setLoadingOlder(true); setPages(value => value + 1) }}>{loadingOlder ? translate("正在读取…") : translate("更早的学习材料")}</button>}
        {failed && <button type="button" className="material-directory-action" onClick={() => setRetry(x => x + 1)}>{translate("重新读取学习材料")}</button>}
        {documentId && parsed.outline.length > 0 && <MaterialOutline key={documentId} nodes={parsed.outline} current={outlineLocation} numbers={numbers}
          completed={progress?.completed_keys} onJump={jumpSection} />}
        {publish && <div data-annotation-directory />}
      </nav></>}
      {removal && <DialogFocus><div className="overlay"><section className="modal library-confirm" role="dialog" aria-label={translate('删除学习材料')} aria-modal="true"
        onKeyDown={event => { if (event.key === 'Escape' && !deleting) { event.stopPropagation(); setRemoval(undefined) } }}>
        <h2>{translate('删除「{0}」？', removal.title)}</h2>
        <p>{translate('删除后将无法打开这份讲义和其中的小测。资料库原件和独立笔记不受影响。')}</p>
        {deleteError && <p role="alert">{deleteError}</p>}
        <div className="inline-actions"><button disabled={deleting} onClick={() => setRemoval(undefined)}>{translate('取消')}</button>
          <button disabled={deleting || !writable} onClick={deleteMaterial}>{deleting ? translate('删除中') : translate('确认删除')}</button></div>
      </section></div></DialogFocus>}
      <div className="workspace-scroll learning-scroll" ref={scroll} tabIndex={quiz ? 0 : undefined}
        onWheel={() => { settleUntil.current = 0 }} onTouchMove={() => { settleUntil.current = 0 }}
        onPointerDown={event => { if (event.target === event.currentTarget) settleUntil.current = 0 }} onKeyDown={event => {
        if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key)) settleUntil.current = 0
        if (!quiz || event.defaultPrevented || event.nativeEvent.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
        if (!(event.target instanceof HTMLElement) || event.target.closest('textarea,select,input:not([type=radio]),[contenteditable=true],details,[role=dialog]')) return
        if (/^[1-9a-i]$/i.test(event.key)) {
          const options = event.currentTarget.querySelectorAll<HTMLInputElement>('.learning-block:not([hidden]) > .material-exercise:first-of-type > fieldset input[type=radio]')
          const option = options[Number(event.key) ? Number(event.key) - 1 : event.key.toUpperCase().charCodeAt(0) - 65]
          if (option && !option.matches(':disabled')) {
            event.preventDefault()
            event.currentTarget.focus({ preventScroll: true })
            option.click()
            option.closest('label')?.scrollIntoView({ block: 'nearest' })
          }
        } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !(event.target instanceof HTMLInputElement)) {
          const next = exercises[quizIndex + (event.key === 'ArrowLeft' ? -1 : 1)]
          if (next) { event.preventDefault(); setQuizBlock(next.id) }
        }
      }} onScroll={event => {
        if (visible) readingTop.current = { location, top: event.currentTarget.scrollTop }
        rememberReading()
      }}>
        <div className="learning-reading material-reading" aria-label={translate("学习材料")}>
          {quiz && <PracticeDirectory task={taskId} documentId={documentId} host={writable ? study?.capabilities : undefined}
            open={document => choose(document ? { documentId: document, quiz: true } : {})} />}
          {fragmentFailed && <div className="study-quiz" role="alert">{translate("讲义内容读取失败。")}<button onClick={() => setRetry(value => value + 1)}>{translate("重新读取讲义")}</button></div>}
          {quiz && !fragmentFailed && <section className="study-quiz" aria-label={translate("讲义练习")}>
            {exercises.length ? <><div className="study-quiz-progress"><span>{translate("第")} {quizIndex + 1} / {exercises.length} {translate("题")}</span><progress aria-label={translate('已提交')} value={submitted} max={exercises.length} /><span>{translate('已提交')} {submitted} / {exercises.length}</span>
              {submitted > 0 && pendingIndex >= 0 && pendingIndex !== quizIndex && <button onClick={() => setQuizBlock(exercises[pendingIndex]?.id)}>{translate('下一道未提交')}</button>}
            </div>
              {exercises.length > 1 && <nav className="quiz-navigation" aria-label={translate('讲义练习')}>
                <button aria-label={translate('上一题')} disabled={!quizIndex} onClick={() => setQuizBlock(exercises[quizIndex - 1]?.id)}><WorkspaceIcon name="chevron" /></button>
                <div className="quiz-numbers" ref={numbersRef}>
                  {exercises.map((exercise, index) => <button key={exercise.id} data-mark={statuses[index]} aria-current={quizIndex === index ? 'step' : undefined}
                    title={statusLabels[statuses[index]!]} aria-label={`${index + 1} · ${statusLabels[statuses[index]!]}`} onClick={() => setQuizBlock(exercise.id)}>{index + 1}</button>)}
                </div>
                <button aria-label={translate('下一题')} disabled={quizIndex === exercises.length - 1} onClick={() => setQuizBlock(exercises[quizIndex + 1]?.id)}><WorkspaceIcon name="chevron" /></button>
              </nav>}</> : failed ? <button onClick={() => setRetry(value => value + 1)}>{translate("重新读取练习")}</button> : !ready || !catalog || (documentId && !fragment) ? <p role="status">{translate("正在读取讲义…")}</p> : <div className="practice-empty">
                <div className="practice-emblem"><WorkspaceIcon name="help" /></div>
                <h2>{material ? translate("这份讲义暂无随堂练习") : translate("请先打开一份讲义")}</h2>
                <div className="inline-actions"><button onClick={study?.learn}>{translate("返回讲义")}</button>{writable && <button className="primary" onClick={study?.ask}>{translate("问 Agent")}</button>}</div>
              </div>}
          </section>}
          {ready && catalog && !hasDirectory && !targetKey && !location.transfer && empty}
          {publish && resumeSection && <div className="study-resume"><WorkspaceIcon name="restore" /><span>{translate("上次读到")} <b><InlineMarkup text={resumeSection.title} /></b></span><button onClick={() => jumpSection(resumeSection)}>{translate("继续阅读")}</button></div>}
          {publish && material && documentId && fragment && <div className="study-caption">{historical ? translate("历史讲义") : translate("讲义")}{progress ? translate(" · 已完成 {0} / {1} 节", progress.completed_keys.length, progress.total) : sections.length > 0 && translate(" · {0} 节", sections.length)}{writable && !historical && translate(" · 可按段追问 Agent")}</div>}
          {location.transfer ? <article data-transfer-question tabIndex={-1} key={location.transfer.document_id}>
            <MaterialExerciseBlock task={taskId} question={location.transfer} modelId={modelId} cursor={cursor} active={writable} onAnswer={onAnswer} locateRequest={locateRequest} onExportFeedback={onExportFeedback} />
          </article> : documentId && material ? <MaterialDocument key={documentId} markQuestion={quiz ? markQuestion : undefined} reading={visible && !quiz && !historical} closeDirectory={() => setDirectoryOpen(false)} quizId={quiz ? exercises[quizIndex]?.id ?? '' : undefined} material={material} fragment={fragment} markup={parsed.markup} taskId={taskId} cursor={cursor} modelId={modelId} writable={writable && !historical} onAsk={historical || !writable ? undefined : onAsk} onAnswer={historical || !writable ? undefined : onAnswer} locateRequest={locateRequest} blockTarget={location} onExportFeedback={onExportFeedback} />
            : unavailable && <p role="status">{translate("这份材料已不可用。请从目录选择其他材料。")}</p>}
          {publish && !quiz && cardError && <div role="alert">{cardError}</div>}
          {publish && !quiz && completion.error && <div role="alert">{completion.error}<button onClick={completion.reload}>{translate("重新加载进度")}</button></div>}
          {publish && !quiz && documentId && currentNode && (sections.length > 1 || progress) && <nav className="study-sections" aria-label={translate("小节导航")}>
            {sections.length > 1 && <button className="section-prev" aria-label={translate('上一节')} title={translate('上一节')} disabled={current <= 0} onClick={() => jumpSection(sections[current - 1]!)}><WorkspaceIcon name="chevron" /></button>}
            <span className="section-index" title={currentNode.title}><b>{current + 1}</b> / {sections.length}</span>
            {sections.length > 1 && <button aria-label={translate('下一节')} title={translate('下一节')} disabled={current >= sections.length - 1} onClick={() => jumpSection(sections[current + 1]!)}><WorkspaceIcon name="chevron" /></button>}
            <span className="section-title" title={currentNode.title}><InlineMarkup text={currentNode.title} /></span>
            {progress && writable && currentKey && <button className={completed ? 'section-reopen' : 'primary'} aria-label={completionLabel} title={completionLabel} disabled={completion.pending || !!completion.error} onClick={() => void toggleSection(currentKey)}>
              <WorkspaceIcon name={completed ? 'restore' : 'check'} /><span>{completionLabel}</span>
            </button>}
          </nav>}
        </div>
      </div>
    </div>
  </div>
}

function flattenSections(nodes: readonly OutlineNode[]): OutlineHeading[] {
  return nodes.flatMap(node => [node, ...flattenSections(node.children)])
}

function outlineTree(headings: readonly OutlineHeading[]): OutlineNode[] {
  const roots: OutlineNode[] = [], ancestors: OutlineNode[] = []
  for (const heading of headings) {
    while (ancestors.length && ancestors.at(-1)!.depth >= heading.depth) ancestors.pop()
    const node: OutlineNode = { ...heading, children: [] }
    const siblings = ancestors.at(-1)?.children ?? roots
    siblings.push(node)
    ancestors.push(node)
  }
  return roots
}

const compactCitationKey = 'pliuna:compact-lesson-citations'

function numberedSources(references: LearningMaterial['sources']) {
  const numbers = new Map<string, number>()
  return references.map(source => {
    if (!numbers.has(source.resource_id)) numbers.set(source.resource_id, numbers.size + 1)
    return { ...source, citationNumber: numbers.get(source.resource_id)!, location: citationLocation(source, source.page) }
  })
}

function projectMaterial(fragment: LearningFragment | null, references?: LearningMaterial['sources']) {
  const sources = references && numberedSources(references)
  const resources = new Map(sources?.map(source => [source.key, source.resource_id]))
  const outline: OutlineNode[] = [], loose: OutlineHeading[] = []
  const markup = new Map<string, ReturnType<typeof parseContentMarkup>>()
  for (const block of fragment?.blocks ?? []) {
    const cited = new Set(block.citation_spans?.map(span => resources.get(span.key)))
    const trailingSourceKeys = block.source_keys?.filter(key => {
      const resource = resources.get(key)
      if (!resource || cited.has(resource)) return false
      cited.add(resource)
      return true
    })
    const parsed = block.kind === 'markdown' ? parseContentMarkup(block.fallback, { sources, trailingSourceKeys }) : undefined
    if (parsed) markup.set(block.id, parsed)
    const headings = parsed?.headings.map(heading => ({ ...heading, id: `${block.id}:${heading.key}`, blockId: block.id })) ?? []
    if (block.title) {
      outline.push(...outlineTree(loose.splice(0)), { id: block.id, blockId: block.id, title: block.title, depth: 0, key: structuredTitleKey, children: outlineTree(headings) })
    } else for (const heading of headings) loose.push(heading)
  }
  outline.push(...outlineTree(loose))
  return { outline, markup }
}

function outlineTrail(nodes: readonly OutlineNode[], current: MaterialLocation | undefined): string[] {
  for (const node of nodes) {
    if (node.blockId === current?.blockId && node.key === (current.sectionKey ?? structuredTitleKey)) return [node.id]
    const children = outlineTrail(node.children, current)
    if (children.length) return [node.id, ...children]
  }
  return []
}

function MaterialOutline({ nodes, current, completed, numbers, onJump }: { nodes: readonly OutlineNode[]; current?: MaterialLocation; completed?: string[]; numbers: ReadonlyMap<string, string>; onJump(node: OutlineHeading): void }) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const outlineId = useId(), trail = outlineTrail(nodes, current), active = trail.at(-1)
  function rows(items: readonly OutlineNode[], root = false) {
    return items.map(node => {
      const hasChildren = node.children.length > 0
      const open = expanded[node.id] ?? (trail.includes(node.id) || (root && items.length === 1))
      const branchId = `${outlineId}-${encodeURIComponent(node.id)}`
      return <li key={node.id}>
        <div className="material-outline-row">
          {hasChildren && <button type="button" className="material-outline-toggle" aria-label={`${open ? translate("折叠") : translate("展开")}：${node.title}`}
            aria-expanded={open} aria-controls={branchId} onClick={() => setExpanded(previous => ({ ...previous, [node.id]: !open }))}><WorkspaceIcon name="chevron" /></button>}
          <button type="button" className="material-directory-item" data-section-number={numbers.get(node.id)} aria-current={node.id === active ? 'location' : undefined} onClick={() => onJump(node)}>{completed?.includes(studySectionKey(node.blockId, node.key)) && <span className="section-check" title={translate("已完成")}><WorkspaceIcon name="check" /></span>}<InlineMarkup text={node.title} /></button>
        </div>
        {hasChildren && <ul className="material-outline-nested" id={branchId} hidden={!open} inert={!open}>{rows(node.children)}</ul>}
      </li>
    })
  }
  return <section className="material-outline" aria-labelledby={`${outlineId}-heading`}>
    <h2 id={`${outlineId}-heading`} className="material-directory-label">{translate('本节目录')}</h2>
    <ul className="material-outline-list">{rows(nodes, true)}</ul>
  </section>
}

function jump(node?: HTMLElement | null, focus = true) {
  const viewport = node?.closest<HTMLElement>('.learning-scroll')
  if (!node || !viewport) return
  const margin = Number.parseFloat(getComputedStyle(node).scrollMarginTop) || 0
  viewport.scrollTop += node.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientTop - margin
  if (focus) node.focus({ preventScroll: true })
}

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

function MaterialDocument({ material, reading, closeDirectory, quizId, markQuestion, fragment, markup, taskId, cursor, modelId, writable, onAsk, onAnswer, blockTarget, locateRequest, onExportFeedback }: { material: LearningMaterial; reading: boolean; closeDirectory(): void; quizId?: string; markQuestion?: MarkQuestion; fragment: LearningFragment | null; markup: ReadonlyMap<string, ReturnType<typeof parseContentMarkup>>; taskId: string; cursor?: number; modelId: string; writable: boolean;
  onAsk?(focus: LearningMaterialFocus, label: string, prompt?: string, quote?: string): void; onAnswer?(selected: SelectedExercise): void; blockTarget?: MaterialLocation; locateRequest(requestId: string): void; onExportFeedback(answerId: string, feedbackId: string): void }) {
  const owner = { material_id: material.document_id }
  const shell = useShellPreferences()
  const language = useLanguage()
  const [compare,setCompare] = useState<CompareTarget>()
  const article = useRef<HTMLElement>(null)
  const highlight = useRef<HighlightActions | null>(null)
  const menu = useWorkspaceMenu()
  const study = useContext(StudyContext)
  const host = study?.capabilities
  const canCompare = !!shell && reading && host?.features.some(feature => feature.id==='host.learning.links' && feature.available)
  const sourcesByKey = useMemo(() => new Map(numberedSources(material.sources).map(entry => [entry.key, entry])), [material.sources, language])
  const [compactCitations, setCompactCitations] = useState(() => {
    try { return localStorage.getItem(compactCitationKey) === 'true' } catch { return false }
  })
  function toggleCitations() {
    setCompactCitations(!compactCitations)
    try { localStorage.setItem(compactCitationKey, String(!compactCitations)) } catch {}
  }
  const proposals = useCardDrafts()
  const annotations = reading && host?.features.some(feature => feature.id === 'host.learning.annotation' && feature.available)
  const [copyFailed, setCopyFailed] = useState(false)
  useEffect(() => {
    if (!reading || !article.current || !fragment) return
    return bindRightDrag(article.current)
  }, [reading, fragment])
  const readSelection = useCallback(() => {
    const current = document.getSelection()
    if (!reading || !fragment || !article.current || !current || current.rangeCount !== 1 || current.isCollapsed || document.querySelector('[role=dialog]')) return
    const selected = selectedText(article.current, fragment, current.getRangeAt(0))
    if (!selected) return
    const { anchor, first, last } = selected
    const part = first.parentElement?.closest<HTMLElement>('[data-learning-edit-fragment]')
    const block = fragment.blocks.find(item => item.id === anchor.start.block_id)
    if (!block) return
    const line = part?.contains(last) && markup.get(block.id)?.fragments.find(item => item.id === part.dataset.learningEditFragment)
    return { anchor, text: anchor.quote,
      focus: { document_id: material.document_id, version: fragment.version, block_id: block.id, selection: { start: anchor.start, end: anchor.end }, ...(line ? { fragment_id: line.id } : {}) },
      label: line ? translate("{0} · 第 {1} 行", block.title ?? block.locator ?? material.title, line.line) : material.title }
  }, [material.document_id, material.title, fragment, markup, reading])
  useEffect(() => {
    if (!reading || !writable || !onAsk) return
    const agent = article.current?.closest('.shell-grid')?.querySelector<HTMLElement>('.agent')
    const root = article.current
    if (!agent || !root) return
    let dragging: ReturnType<typeof readSelection>
    const start = (event: DragEvent) => {
      if (!event.dataTransfer || !root.contains(document.getSelection()?.anchorNode ?? null)) return
      dragging = readSelection()
      if (!dragging) return
      event.dataTransfer.setData('text/plain', dragging.text)
      event.dataTransfer.effectAllowed = 'copy'
    }
    const over = (event: DragEvent) => { if (dragging) { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy' } }
    const drop = (event: DragEvent) => {
      if (!dragging) return
      event.preventDefault(); event.stopPropagation()
      onAsk(dragging.focus, dragging.label, undefined, dragging.text)
      dragging = undefined
    }
    const end = () => { dragging = undefined }
    root.addEventListener('dragstart', start)
    root.addEventListener('dragend', end)
    agent.addEventListener('dragover', over, true)
    agent.addEventListener('drop', drop, true)
    return () => {
      root.removeEventListener('dragstart', start)
      root.removeEventListener('dragend', end)
      agent.removeEventListener('dragover', over, true)
      agent.removeEventListener('drop', drop, true)
    }
  }, [reading, readSelection, writable, onAsk])
  const [source, setSource] = useState<{ key: string; value?: LearningSource; unavailable?: boolean }>()
  const sourcePanel = useRef<HTMLElement>(null), sourceOrigin = useRef<{ trigger: HTMLElement; block: HTMLElement | null }>(null)
  const [extra, setExtra] = useState<{ focus: LearningMaterialFocus; quote: string }>()
  const openSource = useCallback((key: string, trigger: HTMLElement) => {
    sourceOrigin.current = { trigger, block: trigger.closest<HTMLElement>('[data-learning-block]') }
    if (canCompare) { setCompare({key,block:sourceOrigin.current.block?.dataset.learningBlock});return }
    setSource({ key })
    void hostRequest<LearningSource>({ type: 'host.learning.material.source', task_id: taskId, material_id: material.document_id, source_key: key }).then(
      value => setSource(current => current?.key === key ? { key, value } : current),
      () => setSource(current => current?.key === key ? { key, unavailable: true } : current),
    )
  }, [taskId, material.document_id, canCompare])
  useLayoutEffect(() => { if (source?.key) jump(sourcePanel.current) }, [source?.key])
  useEffect(() => { setSource(undefined); setCompare(undefined); setExtra(undefined) }, [fragment?.version, material.document_id])
  const splitRoot = canCompare && article.current?.closest('.material-workspace')
  function contextMenu(event: React.MouseEvent<HTMLElement>) {
    if (!menu || !fragment || !(event.target instanceof Element)) return
    const copy = (text: string) => navigator.clipboard.writeText(text).catch(() => setCopyFailed(true))
    const blocks = menuBlocks(event.nativeEvent)
    const selected = blocks ? undefined : readSelection()
    const hasSelection = !!(selected || blocks)
    const askDisabled = !onAsk || !writable
    const canCompact = quizId === undefined && material.sources.length > 0
    const origin = blocks?.[0] ?? event.target
    const block = origin.closest<HTMLElement>('[data-learning-block]')
    if (!block || !event.currentTarget.contains(block)) return
    const entry = fragment.blocks.find(item => item.id === block.dataset.learningBlock)
    if (!entry) return
    const paragraph = blocks?.[0] ?? origin.closest<HTMLElement>('.learning-table-scroll,.formatted-content-scroll:has(> table),p,li,blockquote,pre,.formatted-content-equation,[data-learning-section]') ?? block
    const range = document.createRange()
    if (blocks) {
      range.setStartBefore(paragraph)
      range.setEndAfter(blocks[blocks.length - 1]!)
    } else range.selectNodeContents(paragraph)
    const anchor = selected?.anchor ?? (entry.kind === 'markdown' || paragraph.closest('[data-annotation-body]') ? selectedText(event.currentTarget, fragment, range)?.anchor : undefined)
    if (blocks && !anchor) return
    let text = anchor?.quote
    if (!text) {
      const clone = paragraph.cloneNode(true) as HTMLElement
      clone.querySelectorAll('button,annotation').forEach(node => node.remove())
      text = clone.textContent?.trim() ?? ''
    }
    const headings = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-learning-section]'))
    const section = headings.filter(node => node === paragraph || node.compareDocumentPosition(paragraph) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1) ?? block
    const label = section === block ? material.title : section.innerText
    const focus = { document_id: material.document_id, version: fragment.version, block_id: anchor?.start.block_id ?? entry.id }
    const sectionKey = section.dataset.learningSection
    const sectionBlock = section.closest<HTMLElement>('[data-learning-block]')?.dataset.learningBlock
    const cardSource = (!hasSelection && paragraph === section && sectionKey && sectionBlock && fragment.blocks.some(item => item.id === sectionBlock && item.kind === 'markdown'))
      ? { ...focus, block_id: sectionBlock, section_key: sectionKey } : anchor
    const fragmentId = event.target.closest<HTMLElement>('[data-learning-edit-fragment]')?.dataset.learningEditFragment
    const part = markup.get(entry.id)?.fragments.find(item => item.id === fragmentId)
    const target = entry.title ?? entry.locator ?? label
    const selectionTitle = selected ? translate('选中「{0}」', selected.text.slice(0, 16)) : blocks && translate('已选中 {0} 段', blocks.length)
    const ask = (prompt?: string) => {
      if (selected) return onAsk?.(selected.focus, selected.label, prompt, selected.text)
      if (!anchor) return onAsk?.(focus, label, `${prompt}：「${text}」`)
      const { start, end, quote } = anchor
      onAsk?.({ ...focus, ...(part ? { fragment_id: part.id } : {}), selection: { start, end } },
        selectionTitle ? `${selectionTitle} · ${material.title}` : part ? translate('{0} · 第 {1} 行', target, part.line) : label, prompt, quote)
    }
    const explainInChat = entry.kind === 'exercise' || entry.kind === 'prediction'
    setCopyFailed(false)
    menu.open(event, { title: selectionTitle ?? translate('{0} · 这一段', label.slice(0, 14)), blocks, anchor: hasSelection ? null : paragraph, icon: 'book', quick: [
      { label: translate('讲这段'), icon: 'chat', disabled: explainInChat ? askDisabled : !modelId || !writable,
        run: () => explainInChat ? ask(translate('用通俗的话讲讲这段，补充理解它所需的背景，并解释关键步骤。'))
          : setExtra({ focus: anchor ? { ...focus, selection: { start: anchor.start, end: anchor.end } } : focus, quote: text }) },
      { label: translate('出题'), icon: 'help', disabled: askDisabled, run: () => ask(translate('根据这段出 3 道练习题')) },
      ...(reading && writable && proposals && cardSource ? [{ label: translate('制卡'), icon: 'cards' as const, disabled: !modelId, run: () => proposals.generate(cardSource, modelId) }] : []),
      { label: translate('复制'), icon: 'copy', run: () => copy(text) }
    ], items: [
      ...(anchor ? [{ label: translate('引用'), icon: 'link' as const, disabled: askDisabled, run: () => ask() }] : []),
      ...(reading && writable && study?.insertNote && text ? [{ label: translate('插入笔记'), icon: 'edit' as const, run: () => {
        study.insertNote?.(taskId, noteQuote(text, material.title, anchor ? { kind: 'lesson', id: material.document_id, version: fragment.version, part: 1,
          selection: { start: anchor.start, end: anchor.end } } : undefined))
      } }] : []),
      ...(anchor ? [
        ...(highlight.current?.reanchor ? [{ label: translate('确认新位置'), run: () => highlight.current?.reanchor?.(anchor) }] : []),
        ...(highlight.current ? [{ label: translate('添加笔记'), icon: 'edit' as const, run: () => highlight.current?.addNote(anchor) }] : []),
        ...(highlight.current ? [{ label: translate('高亮'), colors: inkOptions(color => highlight.current?.create(anchor, color)) }] : []),
        { label: translate('翻译成英文'), icon: 'book' as const, disabled: askDisabled, run: () => ask(translate('把这段翻译成英文，并标出关键术语')) },
        { label: translate('举个生活中的例子'), icon: 'help' as const, disabled: askDisabled, run: () => ask(translate('举个生活中的例子')) },
        { label: translate('在资料库中搜索'), icon: 'search' as const, run: () => menu.search(anchor.quote) }
      ] : []),
      ...(canCompact ? [{ label: translate('收起引用'), checked: compactCitations, run: toggleCitations, separator: true }] : []),
      { ...menu.focus, short: undefined, hint: '⌘.', separator: !canCompact }
    ] })
  }
  return <article ref={article} className="material-document" data-material-id={material.document_id} data-compact-citations={compactCitations && quizId === undefined || undefined} tabIndex={-1} onContextMenu={contextMenu}>
    {reading && writable && fragment && <SelectionToolbar key={`${taskId}:${fragment.version}`} article={article}
      read={readSelection} highlight={highlight} ask={onAsk && (selected => onAsk(selected.focus, selected.label, undefined, selected.text))}
      cards={proposals && modelId ? anchor => proposals.generate(anchor, modelId) : undefined} />}
    {annotations && host && fragment && <AnnotationPanel key={`${host.workspace_generation}:${fragment.version}`} article={article} highlight={highlight} host={host} modelId={modelId} task={taskId} fragment={fragment} title={material.title} writable={writable} closeDirectory={closeDirectory} ask={onAsk} />}
    {copyFailed && <p role="status">{translate('请手动复制')}</p>}
    <h2><InlineMarkup text={material.title} /></h2>
    {!!material.sources.length && <CitationPreview task={taskId} material={material.document_id}/>}
    {canCompare && fragment && <button className="compare-open" aria-expanded={!!compare} onClick={event => {
      sourceOrigin.current={trigger:event.currentTarget,block:null};closeDirectory();setCompare(compare?undefined:{})
    }}>↔ {compare?translate("收起对照"):translate("对照阅读")}</button>}
    {splitRoot && fragment && createPortal(<CompareReader article={article} task={taskId} fragment={fragment} target={compare} close={() => {
      setCompare(undefined); sourceOrigin.current?.trigger.focus({preventScroll:true})
    }}/>,splitRoot)}
    {fragment && <ReadingPosition version={`${fragment.version}:${fragment.blocks.map(block => block.id).join(',')}`}><LearningPresentation quizId={quizId} fragment={fragment} taskId={taskId} owner={owner} sources={material.sources} onSource={openSource} markup={markup}
      afterBlock={block => {
        const cited = new Set(block.kind === 'markdown' ? block.citation_spans?.map(span => sourcesByKey.get(span.key)?.resource_id) : [])
        const references = canCompare && !markup.get(block.id)?.attachedSources && block.source_keys?.map(key => {
          const entry = sourcesByKey.get(key)
          if (!entry || cited.has(entry.resource_id)) return null
          cited.add(entry.resource_id)
          return <button key={key} type="button" className="compare-open" data-learning-source={key} data-citation-number={entry.citationNumber} aria-label={citationLabel(entry)} onClick={event => openSource(key,event.currentTarget)}>
            <span aria-hidden="true">↔</span><span className="citation-name">{entry.label}</span>{entry.location && <span className="citation-location"> · {entry.location}</span>}
          </button>
        })
        if (block.kind === 'exercise') return <>{references}<MaterialExerciseBlock key={block.revision} task={taskId} markQuestion={markQuestion} question={{ document_id: material.document_id, block_id: block.id, question_revision: block.revision }}
          active={writable} modelId={modelId} cursor={cursor} onAnswer={onAnswer} locateRequest={locateRequest} onExportFeedback={onExportFeedback} selectedRevision={blockTarget?.blockId === block.id ? blockTarget.questionRevision : undefined} /></>
        return references
      }} /></ReadingPosition>}
    {extra && <AgentDialog title={translate('讲这段')} icon={<WorkspaceIcon name="sparkle" />} close={() => setExtra(undefined)}>
      <div className="material-perspective">
        {extra.quote && <ExplanationSource title={material.title} quote={extra.quote} />}
        <MaterialExtra taskId={taskId} modelId={modelId} focus={extra.focus} />
      </div>
    </AgentDialog>}
    {source && fragment && <section className="notice" ref={sourcePanel} tabIndex={-1} aria-label={translate("引用原文")}><button type="button" onClick={() => {
      setSource(undefined); const origin = sourceOrigin.current; jump(origin?.trigger.isConnected ? origin.trigger : origin?.block)
    }}>{translate("返回正文")}</button>
      {source.unavailable ? <p role="status">{translate("引用来源已不可用。")}</p> : source.value ? <><CitationReader key={source.key} task={taskId} source={source.value}/>
        {source.value.original_pdf && <MaterialBinaryPreview name={source.value.label} mime="application/pdf" taskId={taskId}
          resourceId={source.value.original_pdf.resource_id} expectedVersion={source.value.original_pdf.version}
          byteLength={source.value.original_pdf.byte_length} initialPage={source.value.original_pdf.page} />}</> : <p role="status">{translate("正在读取引用…")}</p>}
    </section>}
    {material.learning_object_id && <LearningHelp taskId={taskId} modelId={modelId} objectId={material.learning_object_id} revision={cursor} />}
  </article>
}

function ExplanationSource({ title, quote }: { title: string; quote: string }) {
  const source = useRef<HTMLQuoteElement>(null)
  const [long, setLong] = useState(false)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => {
    const element = source.current
    if (!element || expanded) return
    const measure = () => setLong(element.scrollHeight > element.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [quote, expanded])
  return <div className="explanation-source">
    <div><WorkspaceIcon name="doc" /><strong title={title}><InlineMarkup text={title} /></strong>
      {long && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? translate('收起原文') : translate('展开原文')}<WorkspaceIcon name="chevron" />
      </button>}
    </div>
    <blockquote ref={source} data-expanded={expanded}>{quote}</blockquote>
  </div>
}

function ExplanationStream({ text }: { text: string }) {
  const content = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const pane = content.current?.closest<HTMLElement>('.agent-dialog-content')
    if (!pane) return
    const track = () => { follow.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 36 }
    pane.addEventListener('scroll', track)
    return () => pane.removeEventListener('scroll', track)
  }, [])
  useLayoutEffect(() => {
    const pane = content.current?.closest<HTMLElement>('.agent-dialog-content')
    if (pane && follow.current) pane.scrollTop = pane.scrollHeight
  }, [text])
  const html = useMemo(() => ({ __html: renderExplanationMarkup(text, {}, true) }), [text])
  return <div ref={content} className="formatted-content explanation-stream" aria-busy="true" aria-label={translate('正在生成讲解…')} dangerouslySetInnerHTML={html} />
}

function MaterialExtra({ taskId, modelId, focus }: { taskId: string; modelId: string; focus: LearningMaterialFocus }) {
  const [operation, setOperation] = useState<string>()
  const [preview, setPreview] = useState('')
  const [generating, setGenerating] = useState(true)
  const [generationFailed, setGenerationFailed] = useState(false)
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>()
  useEffect(() => {
    if (!copyStatus) return
    const timer = setTimeout(() => setCopyStatus(undefined), 2000)
    return () => clearTimeout(timer)
  }, [copyStatus])
  const [state, setState] = useState<GuidanceState | null>()
  const item = state?.help.representation
  const owner = { object_id: state?.id ?? '', purpose: 'representation' as const, candidate_id: item?.candidate_id }
  const { fragment, failed } = useFragmentState(taskId, owner, item?.state === 'opened')
  const regenerate = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (generating) return
    event.currentTarget.closest('[role=dialog]')?.querySelector<HTMLButtonElement>('.agent-dialog-heading button')?.focus({ preventScroll: true })
    setGenerating(true)
    setPreview('')
    setGenerationFailed(false)
    setCopyStatus(undefined)
    setOperation(crypto.randomUUID())
  }
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>
    const request = { type: 'host.learning.material.help' as const, task_id: taskId, focus }
    const generate = { ...request, purpose: 'representation' as const, model_config_id: modelId }
    let selected = operation
    let previous = ''
    let initial = true
    async function refresh() {
      const started = performance.now()
      try {
        let next = await hostRequest<GuidanceState | null>(initial && operation ? { ...generate, operation_key: operation } : request)
        if (!live) return
        const candidate = next?.help.representation
        if (selected && candidate?.candidate_id !== selected) {
          next = await hostRequest<GuidanceState | null>({ ...generate, candidate_id: selected })
        } else if (candidate?.state === 'ready' && candidate.candidate_id) {
          next = await hostRequest<GuidanceState | null>({ ...generate, candidate_id: candidate.candidate_id })
        } else if (!operation && initial && (!candidate || ['missing', 'failed', 'unavailable'].includes(candidate.state))) {
          next = await hostRequest<GuidanceState | null>({ ...generate, operation_key: crypto.randomUUID() })
        }
        if (!live) return
        initial = false
        if (next?.help.representation?.state === 'preparing') {
          selected ??= next.help.representation.candidate_id
          const text = next.help.representation.preview
          const changed = text && text !== previous
          if (changed) { previous = text; setPreview(text) }
          const interval = changed ? 100 : 180
          timer = setTimeout(refresh, Math.max(32, interval - (performance.now() - started)))
          return
        }
        if (next?.help.representation?.state !== 'opened') throw new Error('Explanation unavailable')
        setState(next)
        setCopyStatus(undefined)
        setGenerating(false)
      } catch {
        if (!live) return
        setPreview('')
        setGenerationFailed(true)
        setGenerating(false)
      }
    }
    void refresh()
    return () => { live = false; clearTimeout(timer) }
  }, [taskId, focus, modelId, operation])
  if (preview && (generating || (!fragment && !failed))) return <ExplanationStream text={preview} />
  if (generating && !item) return <GenerationPreview label={translate('正在生成讲解…')} />
  if (item?.state !== 'opened' || (failed && !item.text)) return <div role="status">{translate('暂时无法生成讲解。')}
    <button type="button" disabled={generating} onClick={regenerate}><WorkspaceIcon name="refresh" />{translate('重试')}</button>
  </div>
  if (!fragment && !item.text) return <GenerationPreview label={translate('加载中…')} />
  const copy = async () => {
    try {
      const text = fragment ? (await hostRequest<{ text: string }>({ type: 'host.learning.fragment.export', task_id: taskId, ...owner, document_id: fragment.document_id, version: fragment.version })).text : item.text!
      await navigator.clipboard.writeText(explanationMarkdown(text))
      setCopyStatus('copied')
    } catch { setCopyStatus('failed') }
  }
  return <>
    {fragment ? <LearningPresentation explanation taskId={taskId} owner={owner} fragment={fragment} />
      : <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderExplanationMarkup(item.text!) }} />}
    {generationFailed && <p role="status">{translate('重新生成失败，已保留原讲解。')}</p>}
    <footer>
      <button type="button" onClick={regenerate} aria-disabled={generating} aria-busy={generating}><WorkspaceIcon name="refresh" />
        {generating ? translate('正在生成讲解…') : translate('重新生成')}
      </button>
      <button type="button" onClick={copy} aria-live="polite"><WorkspaceIcon name={copyStatus === 'copied' ? 'check' : 'copy'} />
      {copyStatus === 'copied' ? translate('已复制') : copyStatus === 'failed' ? translate('复制失败') : translate('复制讲解')}
    </button></footer>
  </>
}
