import { translate, language, useLanguage } from './i18n'
import { MaterialExercisePane, questionKey, type SelectedExercise } from './MaterialExercise'
import type { GuidanceSelection } from '../../shared/learning-guidance'
import type { LearningResume } from '../../shared/learning-continuity'
import type { LearningMaterialPage } from '../../shared/learning-presentation'
import type { LearningFragmentRef } from '../../shared/learning-presentation'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { HostRequest, LearningSource, ManagedAnswerRetry, Snapshot, SyncCursor, SyncReply, Task, TaskListItem, TaskMessage, View } from '../../shared/types'
import { availableModels, type ModelState } from './ModelSettings'
import { hostRequest } from './host-request'
import { NextShell } from './NextShell'
import { TaskEntry } from './TaskEntry'
import { useTaskOrder, validProgress } from './TaskOrder'
import { ProgressRing } from './ProgressRing'
import { applySync } from './sync'
import { AgentPanel } from './AgentPanel'
import type { RequestAction, ApprovalLocation } from './RequestLinks'
import { PublishedFlowVersion, type PublishedFlowContent } from './PublishedFlowContent'
import type { FlowApprovalSummary, FlowContentOperation, FlowDetail, FlowSummary, FlowTarget, FlowTodo } from '../../shared/execution-flow'
import { ApprovalCard, approvalLabel } from './ApprovalCard'
import { taskStatus, type RequestQueueState } from './task-status'
import { TaskData, ExecutionHistory, AnswerHistory, RecordBrowser, viewTitle } from './TaskInspector'
import { AgentDialog, DialogFocus } from './Dialog'
import { Materials } from './Materials'
import { LibraryIntake } from './LibraryIntake'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { CitationContent } from './CitationPreview'
import { StorageStatus, type ReplicaRetirementStatus } from './StorageStatus'
import { PluginSettings } from './PluginSettings'
import { bindManagedBehaviors } from './managed-behaviors'
import { ExportPanel } from './ExportPanel'
import type { WorkspaceHandle } from './WorkspaceLayout'
import { ApplicationSettings, type SettingsPage } from './ApplicationSettings'
import { DataSettings, type DataWrite } from './DataSettings'
import { ArchiveSettings } from './ArchiveSettings'
import { readTaskPage } from './task-directory'
import { WorkspaceIcon } from './WorkspaceIcon'
import { AgentInput, isAgentCommand, StudyPrompts } from './StudyWorkspace'
import { readTextSize, applyTextSize, managedTextStyles, scaleManagedInlineText } from './text-size'
import { managedThemeStyles, themeManagedInlineStyles } from './managed-theme'
import { shortcutLabel } from './desktop-platform'
import { captureChapterPosition, chapterElement, restoreChapterPosition, type ChapterPosition } from './chapter-presentation'
import { RequestComposer, type MaterialDraft } from './RequestComposer'
import { AgentModelControls } from './AgentModelControls'
import { modelErrorMessage } from './model-errors'
import { MessageComposer, type MessageLink } from './MessageActions'
import { LearningMaterialWorkspace, type MaterialLocation } from './LearningMaterialWorkspace'
import { SubmissionWorkspace, useSubmissionWorkspace } from './submission-workspace'
import { setSubmissionWorkspace, useLearningSubmission, useOpenManagedForms, type ManagedFormIdentity } from './use-learning-submission'
import { clearThreadDraft, setDraftWorkspace } from './use-window-draft'
import { SubmissionRecovery } from './SubmissionRecovery'
import { useMaterialWrites } from './material-writes'
import './tokens.css'
import './legacy-aliases.css'
import './style.css'
import './shell.css'
import './learning-sidebar.css'
import './sidebar-motion.css'
import './window-titlebar.css'
import './button-interactions.css'
import './components.css'
import './scrollbars.css'
import scrollbarStyles from './scrollbars.css?inline'
import { autoHideScrollbars } from './scrollbars'


const request = hostRequest
type FlowPractice = Extract<FlowTodo, { kind: 'practice' }>
type FormLocation = { key: string; target: FlowPractice | Pick<FlowPractice, 'view_id' | 'revision' | 'form_id'> }
type AnswerSubmission = Extract<HostRequest, { type: 'answer.submit' }>
type WorkspaceTab = 'learning' | 'surface' | 'data' | 'answers' | 'execution' | 'resources' | 'published-version'
type ComposerLinks = { skill?: import('./agent-skills').AgentSkill; practiceTarget?: 'quiz' | 'cards'; practice?: import('../../shared/learning-practice').PracticeReference[]; notes?: import('./RequestComposer').NoteDraft[]; message?: MessageLink; guidance?: GuidanceSelection; material?: MaterialDraft[]; clarification?: string }
interface ViewEditor { taskId: string; hold(reason?: 'page'): () => void; save(token?: string): Promise<void> }
type SurfaceActionPage = { metadata: { state: string; result?: string | null }; data: { result_data?: { code?: string; error?: { code?: string } }; text?: string }; representation?: string; truncated?: boolean; next_cursor?: string | null }
async function surfaceOutcome(taskId: string, actionId: string): Promise<{ settled: boolean; error: string }> {
  const read = (cursor?: string) => request<SurfaceActionPage>({ type: 'task.query', task_id: taskId, query: { type: 'read', input: { target: { kind: 'action', id: actionId }, ...(cursor ? { cursor } : {}) } } })
  let page = await read()
  const result = page.metadata.result
  if (page.metadata.state !== 'ended' || !['success', 'not_executed', 'failure', 'cancelled'].includes(result ?? '')) return { settled: false, error: translate("原替换结果尚未确认，输入继续暂停。") }
  if (result === 'success') return { settled: true, error: '' }
  let value = page.data
  if (page.representation) {
    let text = page.data.text ?? ''
    while (page.truncated) {
      if (!page.next_cursor) throw new Error(translate("原动作结果缺少后续页"))
      page = await read(page.next_cursor)
      text += page.data.text ?? ''
    }
    value = JSON.parse(text) as SurfaceActionPage['data']
  }
  const code = value.result_data?.code ?? value.result_data?.error?.code
  const reason = code === 'RUNNER_OUTPUT_INCOMPLETE' ? translate("发布完整性校验未通过") : code === 'VERSION_CONFLICT' ? translate("正文或输入版本已变化") : result === 'cancelled' ? translate("原动作已取消") : translate("原动作未提交")
  return { settled: true, error: translate("替换未完成：{0}{1}。当前正文和输入已保留。", reason, code ? `（${code}）` : '') }
}
const isReadingHandout = (view: View) => !view.presentation.error && view.bundle.state.compatibility_version === 'learning-content-v1' && !view.bundle.forms.length && !view.bundle.behaviors.length
const handoutSections = (view: View) => view.chapter_manifest?.content_tree?.nodes.filter(node => node.kind === 'section' && node.tag !== 'h1' && node.title) ?? []

function HandoutDirectory({ handouts }: { handouts: View[] }) {
  const entries = handouts.map((view, index) => ({ view, title: viewTitle(view, index), sections: handoutSections(view) }))
  if (!entries.length || entries.length === 1 && entries[0]!.sections.length <= 1) return null
  return <nav className="content-directory" aria-label={translate("章节目录")}>
    <label htmlFor="handout-location">{translate("章节")}</label>
    <select id="handout-location" value="" onChange={event => {
      const [viewId, sectionId] = event.target.value.split('/')
      const managed = document.getElementById(`content-${viewId}`)
      const section = entries.find(entry => entry.view.id === viewId)?.sections.find(node => node.node_id === sectionId)
      const host = managed?.querySelector('[data-managed-root]')?.shadowRoot?.querySelector<HTMLElement>('[data-view]')
      const target = section && host ? chapterElement(host, section.selector) : managed
      target?.scrollIntoView({ block: 'start' })
    }}>
      <option value="" disabled>{translate("定位到章节…")}</option>
      {entries.length === 1 ? entries[0]!.sections.map(section => <option key={section.node_id} value={`${entries[0]!.view.id}/${section.node_id}`}>{section.title}</option>)
        : entries.map(({ view, title, sections }) => <optgroup key={view.id} label={title}>
          <option value={view.id}>{title}</option>
          {sections.map(section => <option key={section.node_id} value={`${view.id}/${section.node_id}`}>{section.title}</option>)}
        </optgroup>)}
    </select>
  </nav>
}

type FormSubmit = (payload: AnswerSubmission) => Promise<boolean>
function ManagedFormSubmission({ taskId, identity, register, onAccepted }: { taskId: string; identity: ManagedFormIdentity;
  register(form: string, submit: FormSubmit): () => void; onAccepted(intent: string | undefined, recovered: boolean): void }) {
  const answer = useLearningSubmission(taskId, identity, {
    explain: error => (error as { code?: string }).code === 'LEARNING_ANSWER_UNAVAILABLE'
      ? translate("原练习已关闭，未交卷。退出练习后，可主动提交普通作答。") : String(error),
    onAccepted: (_key, _sameDraft, receipt) => onAccepted(receipt.intent_key ?? receipt.answer?.intent_key, receipt.state === 'answer_accepted'),
  })
  const submit = useRef(answer.submit); submit.current = answer.submit
  const formId = identity[2]
  useLayoutEffect(() => register(formId, payload => submit.current(payload)), [register, formId])
  return answer.notice && !answer.pending ? <p role="alert">{answer.notice}</p> : null
}

function PendingManagedForm({ taskId, identity, generation, disabled, onSettled }: { taskId: string; identity: ManagedFormIdentity;
  generation: string; disabled: boolean; onSettled(message: string): void }) {
  const [, view, form, revision] = identity
  const submission = useLearningSubmission(taskId, identity, {
    canRetry: () => !disabled,
    verifyRetry: submission => submission.type === 'answer.submit'
      ? request<ManagedAnswerRetry>({ type: 'host.learning.answer.retry-status', workspace_generation: generation, submission })
      : Promise.reject(Error('Expected an original answer submission')),
    onAccepted: (_key, _sameDraft, receipt) => { if (receipt.state === 'answer_accepted') onSettled(translate("已找到原作答，提交已确认。")) },
    onAbandoned: () => onSettled(translate("已放弃原提交。")),
  })
  return submission.pending ? <div className="notice"><p>{translate("内容")} {view} {translate("· 表单")} {form} · v{revision}</p>
    <SubmissionRecovery submission={submission} label={translate("查询已保存作答状态")} disabled={disabled} />
    {submission.notice && <p role="status">{submission.notice}</p>}
  </div> : null
}

function ManagedFormRecovery({ snapshot, disabled, refresh }: { snapshot: Snapshot; disabled: boolean; refresh(): Promise<void> }) {
  const forms = useOpenManagedForms(snapshot.task.id)
  const [notice, setNotice] = useState('')
  if (!forms.length && !notice) return null
  return <section className="notice" aria-label={translate("原交卷恢复")}>
    {forms.length > 0 && <p>{translate("有交卷结果待核对。其他表单仍可交卷。")}</p>}
    {forms.map(identity => <PendingManagedForm key={JSON.stringify(identity)} taskId={snapshot.task.id} identity={identity}
      generation={snapshot.workspace_generation ?? ''} disabled={disabled} onSettled={message => { setNotice(message); void refresh().catch(() => {}) }} />)}
    {notice && <p role="status">{notice}</p>}
  </section>
}

function ManagedView({ view, taskId, viewOffset, enabled, refresh, onDirty, onSubmission, register, practice, onPracticeAccepted, onGuide }: { onGuide?(form: string): void; practice?: FlowPractice; onPracticeAccepted(intent: string): void; view: View; taskId: string; viewOffset: number; enabled: boolean; refresh: () => Promise<void>; onDirty: (id: string, dirty: boolean) => void; onSubmission: (id: string, pending: boolean) => void; register: (id: string, editor: ViewEditor | null) => void }) {
  const { epoch } = useSubmissionWorkspace()
  const root = useRef<HTMLDivElement>(null)
  const practiceRef = useRef(practice); practiceRef.current = practice
  const content = useRef<HTMLDivElement | null>(null)
  const pending = useRef(new Map<string, unknown>())
  const revision = useRef(view.state_revision)
  const saving = useRef<Promise<void> | null>(null)
  const firstChange = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [status, setStatus] = useState("已保存")
  const submitting = useRef(new Set<string>())
  const preparing = useRef(new Set<string>())
  const [resetCounter, setResetCounter] = useState(0)
  const resetDraft = useRef<View | null>(null)
  const renderedRevision = useRef(view.revision)
  const conflict = useRef(false)
  const held = useRef(false)
  const bindings = useRef<ReturnType<typeof bindManagedBehaviors> | null>(null)
  const position = useRef<ChapterPosition | null>(null)
  const heldFocus = useRef<ChapterPosition['focus']>(undefined)
  const currentManifest = useRef(view.chapter_manifest)
  currentManifest.current = view.chapter_manifest
  const checked = view.presentation
  const handout = isReadingHandout(view)
  const unknownForms = useOpenManagedForms(taskId).filter(([, id]) => id === view.id)
  const pendingForms = useRef(new Set<string>())
  pendingForms.current = new Set(unknownForms.map(([, , id]) => id))
  const formSubmits = useRef(new Map<string, FormSubmit>())
  const registerForm = useCallback((id: string, submit: FormSubmit) => {
    formSubmits.current.set(id, submit)
    return () => { if (formSubmits.current.get(id) === submit) formSubmits.current.delete(id) }
  }, [])
  function updateSubmitButtons() {
    for (const b of view.bundle.behaviors) if (b.type === 'submit') {
      const button = root.current?.shadowRoot?.getElementById(`v-${view.id}-${b.element_id}`) as HTMLButtonElement | null
      if (button) button.disabled = pendingForms.current.has(b.form_id) || submitting.current.has(b.form_id)
    }
  }
  const updateSubmitButtonsRef = useRef(updateSubmitButtons); updateSubmitButtonsRef.current = updateSubmitButtons
  useLayoutEffect(() => {
    onSubmission(view.id, !!unknownForms.length || !!submitting.current.size)
    updateSubmitButtons()
  })
  useLayoutEffect(() => () => onSubmission(view.id, false), [view.id])
  async function save(token?: string): Promise<void> {
    clearTimeout(timer.current)
    if (saving.current) { await saving.current; if (pending.current.size) return save(token); return }
    if (!pending.current.size) return
    if (conflict.current) throw new Error(translate("保留了本地输入；请先明确选择如何处理版本冲突"))
    const changes = new Map(pending.current)
    pending.current.clear()
    const fields = [...changes].map(([path, value]) => ({ path, value }))
    const first = fields.shift()!
    const nonemptyFields: [{ path: string; value: unknown }, ...{ path: string; value: unknown }[]] = [first, ...fields]
    const operation = (async () => {
      setStatus("保存中")
      try {
        const result = await request<{ state_revision: number }>({ type: 'draft.save', task_id: taskId, view_id: view.id, view_revision: view.revision, expected_state_revision: revision.current, fields: nonemptyFields, ...(token ? { maintenance_token: token } : {}) })
        revision.current = result.state_revision; firstChange.current = 0
        onDirty(view.id, pending.current.size > 0)
        setStatus(pending.current.size ? "未保存" : "已保存")
      } catch (e) {
        for (const [path, value] of changes) if (!pending.current.has(path)) pending.current.set(path, value)
        conflict.current = true; setStatus(String(e)); throw e
      }
    })()
    saving.current = operation
    try { await operation } finally { saving.current = null }
  }
  useLayoutEffect(() => {
    const shadow = root.current!.shadowRoot ?? root.current!.attachShadow({ mode: 'open' })
    if (checked.error) { shadow.replaceChildren(); register(view.id, null); return }
    const style = document.createElement('style')
    style.textContent = 'button,input,textarea,select{font-size:var(--fs-sm)}\n' + managedTextStyles(checked.css) + '\n' + managedThemeStyles(checked.css) + '\n' + scrollbarStyles
    const host = document.createElement('div')
    host.dataset.view = 'v-' + view.id
    host.inert = held.current
    content.current = host
    shadow.replaceChildren(style, host)
    const stopScrollbars = autoHideScrollbars(shadow)
    const replaced = renderedRevision.current !== view.revision
    if (replaced) resetDraft.current = null
    renderedRevision.current = view.revision
    revision.current = (resetDraft.current ?? view).state_revision
    conflict.current = replaced && pending.current.size > 0
    setStatus(conflict.current ? "内容已更新；本地未保存输入已保留" : "已保存")
    host.innerHTML = checked.html
    scaleManagedInlineText(host)
    themeManagedInlineStyles(host)
    const preventSubmit = (event: Event) => event.preventDefault()
    const preventNavigation = (event: MouseEvent) => {
      const link = (event.target as Element).closest('a,area')
      if (!link) return
      event.preventDefault()
      const id = link.getAttribute('href')?.slice(1)
      if (id) host.querySelector('#' + CSS.escape(id))?.scrollIntoView({ block: 'nearest' })
    }
    host.addEventListener('submit', preventSubmit)
    host.addEventListener('click', preventNavigation)
    bindings.current = bindManagedBehaviors(host, 'v-' + view.id, view.bundle, (resetDraft.current ?? view).draft, (field, value) => {
      pending.current.set(field, value)
      onDirty(view.id, true)
      setStatus("未保存"); if (!firstChange.current) firstChange.current = Date.now()
      clearTimeout(timer.current)
      timer.current = setTimeout(() => { void save().catch(() => {}) }, Math.min(500, Math.max(0, 2000 - (Date.now() - firstChange.current))))
    }, () => held.current)
    for (const b of view.bundle.behaviors) {
      const el = host.querySelector<HTMLElement>('#v-' + view.id + '-' + b.element_id)!
      if (b.type === 'submit') el.onclick = async () => {
        const form = b.form_id, send = formSubmits.current.get(form)
        if (!send || submitting.current.has(form) || held.current || pendingForms.current.has(form)) return
        const binding = practiceRef.current
        if (binding?.form_id === b.form_id && binding.revision !== view.revision) {
          setStatus("原练习的题面已更新，未交卷。请先退出原练习。"); return
        }
        submitting.current.add(form); preparing.current.add(form); onSubmission(view.id, true); updateSubmitButtons()
        try {
          await save()
          if (!host.isConnected || renderedRevision.current !== view.revision || practiceRef.current !== binding) return
          const intent: AnswerSubmission = { type: 'answer.submit', protocol: 'managed-answer/v2', task_id: taskId, expected_epoch: epoch, view_id: view.id, view_revision: view.revision, expected_state_revision: revision.current, form_id: b.form_id, request_key: crypto.randomUUID(),
            ...(binding?.form_id === b.form_id && binding.revision === view.revision ? { intent_key: binding.intent_key } : {}) }
          preparing.current.delete(form)
          await send(intent)
        } catch (e) { setStatus(String(e)) }
        finally { preparing.current.delete(form); submitting.current.delete(form); if (root.current?.isConnected) { updateSubmitButtonsRef.current(); onSubmission(view.id, !!submitting.current.size || !!pendingForms.current.size) } }
      }
    }
    const trackFocus = (event: FocusEvent) => {
      if (held.current && !event.composedPath().includes(host) && event.target !== document.body) heldFocus.current = undefined
    }
    document.addEventListener('focusin', trackFocus, true)
    if (position.current) { restoreChapterPosition(position.current, host, view.chapter_manifest); position.current = null }
    updateSubmitButtons()
    register(view.id, { taskId, save, hold: reason => {
      if (held.current || (reason === 'page' ? preparing.current.size : submitting.current.size || pendingForms.current.size))
        throw new Error(reason === 'page' ? translate("正在保存交卷前的输入，请稍后翻页。") : translate("答案提交或替换未确认，请先核对原结果；不会创建恢复点"))
      clearTimeout(timer.current)
      heldFocus.current = captureChapterPosition(host, view.chapter_manifest).focus
      held.current = true; host.inert = true
      return () => {
        held.current = false; host.inert = false
        const current = content.current
        if (current) current.inert = false
        if (current?.isConnected && heldFocus.current) restoreChapterPosition({ focus: heldFocus.current }, current, currentManifest.current)
        heldFocus.current = undefined
      }
    } })
    return () => {
      position.current = captureChapterPosition(host, view.chapter_manifest)
      if (!position.current.focus && heldFocus.current) position.current.focus = heldFocus.current
      document.removeEventListener('focusin', trackFocus, true)
      stopScrollbars()
      clearTimeout(timer.current); register(view.id, null)
      bindings.current?.dispose(); bindings.current = null
      host.removeEventListener('submit', preventSubmit)
      host.removeEventListener('click', preventNavigation)
      content.current = null
      host.querySelectorAll<HTMLInputElement>('input,textarea,select').forEach(el => { el.oninput = null })
      host.querySelectorAll<HTMLButtonElement>('button').forEach(el => { el.onclick = null })
    }
  }, [view.id, view.revision, checked.error?.code, resetCounter])
  useEffect(() => {
    if (view.state_revision < revision.current) return
    if (view.state_revision !== revision.current && !saving.current) {
      if (pending.current.size) { conflict.current = true; setStatus("版本冲突：本地输入已保留，不会自动覆盖远端"); return }
      revision.current = view.state_revision
      bindings.current?.sync(view.draft)
    }
  }, [view.state_revision])
  return <article className={handout ? 'managed managed-handout' : 'managed'} id={`content-${view.id}`}>
    {!handout && <header className="view-meta"><span>{translate("内容 · v")}{view.revision}</span><span role="status">{checked.error ? translate("已阻止呈现") : translate(status)}</span></header>}{checked.error && <p className="error" role="alert">{translate(checked.error.message)}（{checked.error.code}）</p>}
    {unknownForms.length > 0 && <p className="error" role="alert">{translate("答案提交结果未知；请先核对原提交。")}</p>}
    {view.bundle.forms.map(({ id }) => <ManagedFormSubmission key={`${id}:${view.revision}`} taskId={taskId} identity={['managed-form', view.id, id, view.revision]}
      register={registerForm} onAccepted={(intent, recovered) => {
        if (intent && practiceRef.current?.intent_key === intent) { practiceRef.current = undefined; onPracticeAccepted(intent) }
        setStatus(recovered ? "已同步保存状态 · 已找到原作答" : "提交成功 · 已保存不可变答案"); void refresh().catch(() => {})
      }} />)}
    {conflict.current && <div className="error"><button onClick={async () => {
    const next = await request<Snapshot>({ type: 'task.snapshot', task_id: taskId, view_offset: viewOffset })
    const remote = next.views.find(v => v.id === view.id)
    if (!remote || remote.revision !== view.revision) { setStatus("内容版本变化，请关闭此任务后重新打开"); return }
    pending.current.clear(); conflict.current = false; revision.current = remote.state_revision
    resetDraft.current = remote; onDirty(view.id, false); setResetCounter(n => n + 1); setStatus("已载入远端保存版本")
  }}>{translate("放弃本地输入并重新加载")}</button><p>{translate("本地未保存值：")}{JSON.stringify([...pending.current])}</p></div>}
    <div className="view-boundary">{onGuide && view.bundle.forms.map(form => <button key={form.id} disabled={!enabled} type="button" onClick={() => onGuide(form.id)}>{translate("对这道题提问")}</button>)}<div ref={root} data-managed-root="" /></div>
  </article>
}
const taskTime = () => new Intl.DateTimeFormat(language(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const todayTime = () => new Intl.DateTimeFormat(language(), { hour: '2-digit', minute: '2-digit' })
function TaskTime({ at }: { at?: string | null }) {
  if (!at || !Number.isFinite(Date.parse(at))) return null
  const date = new Date(at), today = date.toDateString() === new Date().toDateString()
  return <time dateTime={at}>{today ? translate("今天 {0}", todayTime().format(date)) : taskTime().format(date)}</time>
}
function directoryStatus(task: TaskListItem) {
  if (task.archived) return translate("已归档")
  if (task.state !== 'active') return taskStatus(task)
  return { ready: translate("就绪"), review: translate("待确认"), running: translate("执行中") }[task.phase]
}

function App() {
  useLanguage()
  const [tasks, setTasks] = useState<TaskListItem[]>([])
  const taskQueryGeneration = useRef(0)
  const [taskCursor, setTaskCursor] = useState<string | null>(null)
  const [taskOrder, setTaskOrder] = useState<{ revision: number; next: string | null }>()
  const taskPageLimit = useRef(50)
  const taskFilter = useRef('')
  const taskDirectoryButton = useRef<HTMLButtonElement>(null)
  const [filterOpen, setFilterOpen] = useState(false)
  const filterInput = useRef<HTMLInputElement>(null)
  const movedTaskButton = useRef<HTMLButtonElement | null>(null)
  const organizing = useRef<{ archiveTaskId: string | null } | null>(null)
  const [organization, setOrganization] = useState<typeof organizing.current>(null)
  const organizationPending = organization !== null
  const [organizationFeedback, setOrganizationFeedback] = useState<{ error: boolean; text: string } | null>(null)
  useEffect(() => {
    if (!organizationFeedback || organizationFeedback.error) return
    const timeout = setTimeout(() => setOrganizationFeedback(null), 2400)
    return () => clearTimeout(timeout)
  }, [organizationFeedback])
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const installedSnapshot = useRef<Snapshot | null>(null)
  const [taskQueue, setTaskQueue] = useState<RequestQueueState | null>(null)
  const [error, setError] = useState('')
  const [text, setComposerText] = useState('')
  const [composerLinks, setComposerLinks] = useState(new Map<string, ComposerLinks>())
  function editComposerLinks(task: string, update: Partial<ComposerLinks> | ((previous: ComposerLinks) => Partial<ComposerLinks>)) {
    const current = installedSnapshot.current
    if (current?.task.id !== task) return
    const key = draftKey(current)
    setComposerLinks(old => {
      const previous = old.get(key) ?? {}
      const patch = typeof update === 'function' ? update(previous) : update
      const next = new Map(old), value = { ...previous, ...patch }
      if (!value.material?.length) delete value.material
      if (!value.notes?.length || patch.message || patch.clarification) delete value.notes
      if (!value.practice?.length || patch.message || patch.clarification || patch.guidance) delete value.practice
      if (patch.message || patch.clarification || patch.guidance) delete value.practiceTarget
      if (patch.guidance || patch.material || patch.clarification || patch.notes || patch.practice || patch.practiceTarget) delete value.message
      if (value.skill || value.practiceTarget || value.practice || value.notes || value.message || value.guidance || value.material || value.clarification) next.set(key, value)
      else next.delete(key)
      return next
    })
  }
  function selectGuidance(task: string, selection?: GuidanceSelection) {
    editComposerLinks(task, { guidance: selection })
    if (selection) focusComposer()
  }
  const latestComposerText = useRef('')
  function setText(value: string) {
    latestComposerText.current = value
    setComposerText(value)
  }
  const [title, setTitle] = useState('')
  const [firstQuestion, setFirstQuestion] = useState('')
  const [firstSkill, setFirstSkill] = useState<ComposerLinks['skill']>()
  const [draftCommandOpen, setDraftCommandOpen] = useState(false)
  const taskNameComposing = useRef(false)
  const [creating, setCreating] = useState(false)
  const [creationError, setCreationError] = useState('')
  const [busy, setBusy] = useState(false)
  const [textSize, setTextSize] = useState(readTextSize)
  useLayoutEffect(() => { applyTextSize(textSize) }, [textSize])
  useLayoutEffect(() => {
    const button = movedTaskButton.current
    movedTaskButton.current = null
    if (!button || document.activeElement !== document.body) return
    if (button.isConnected) button.focus()
    else taskDirectoryButton.current?.focus()
  }, [tasks])
  const workspace = useRef<WorkspaceHandle>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsPage, setSettingsPage] = useState<SettingsPage>('appearance')
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [savingLevel, setSavingLevel] = useState(false)
  const [exportTarget, setExportTarget] = useState<{ key: string; initialFeedback?: import('../../shared/types').ExportFeedbackReference }>()
  const [preferredModel, setPreferredModel] = useState(() => {
    try { return localStorage.getItem('pliuna-main-model') ?? '' } catch { return '' }
  })
  const [models, setModels] = useState<ModelState>({ models: [], approval: { mode: 'manual', model_id: '' } })
  const available = availableModels(models.models)
  const modelId = preferredModel ? available.find(model => model.id === preferredModel)?.id ?? '' : available[0]?.id ?? ''
  function setModelId(id: string) {
    setPreferredModel(id)
    try { localStorage.setItem('pliuna-main-model', id) } catch { return }
  }
  const [filter, setFilter] = useState('')
  const [tabChoice, setTab] = useState<WorkspaceTab | 'auto'>('auto')
  const tab = tabChoice === 'auto' ? 'learning' : tabChoice
  const liveTab = useRef(tab); liveTab.current = tab
  const flowKey = snapshot ? `${snapshot.task.id}:${snapshot.workspace_generation}:${snapshot.runtime_epoch}` : ''
  const exportOpen = exportTarget?.key === flowKey
  const openFeedbackExport = (answer_id: string, feedback_id: string) => setExportTarget({ key: flowKey, initialFeedback: { answer_id, feedback_id } })
  const [agentTarget, setAgentTarget] = useState<{ key: string; target: ApprovalLocation | { messageId: string } } | null>(null)
  const [queueTarget, setQueueTarget] = useState<{ key: string; id: string } | null>(null)
  const [flowContent, setFlowContent] = useState<PublishedFlowContent | null>(null)
  const [flowPractice, setFlowPractice] = useState<FormLocation | null>(null)
  const [sourceTarget, setSourceTarget] = useState<{ key: string; value: LearningSource }>()
  const [flowAnswer, setFlowAnswer] = useState<{ key: string; answerId: string; feedbackId: string } | null>(null)
  const [recordTask, setRecordTask] = useState('')
  const practicePage = tab === 'answers'
  const quiz = practicePage && recordTask !== flowKey && flowAnswer?.key !== flowKey
  const [flowRecord, setFlowRecord] = useState<{ key: string; action: RequestAction; source: FlowSummary; approval?: FlowApprovalSummary; operation?: FlowContentOperation } | null>(null)
  const [flowRecordPending, setFlowRecordPending] = useState(false)
  const [flowRecordStatus, setFlowRecordStatus] = useState('')
  const [connected, setConnected] = useState(false)
  const [selectedExercise, selectExercise] = useState<{ task: string; item: SelectedExercise }>()
  const [materialTarget, setMaterialTarget] = useState<{ task: string; location: MaterialLocation }>()
  const [readingMaterial, setReadingMaterial] = useState<{ key: string; material: LearningFragmentRef }>()
  const onReadingMaterial = useCallback((material?: LearningFragmentRef) => {
    setReadingMaterial(current => material ? { key: flowKey, material } : current?.key === flowKey ? undefined : current)
  }, [flowKey])
  const composerDrafts = useRef(new Map<string, string>())
  const draftKey = (snapshot: Snapshot) => JSON.stringify([snapshot.workspace_generation, snapshot.task.id, snapshot.agent_thread])
  const composer = useRef<HTMLTextAreaElement>(null)
  const [composerFocus, setComposerFocus] = useState(false)
  function focusComposer() {
    workspace.current?.showAgent()
    setComposerFocus(true)
  }
  useLayoutEffect(() => {
    if (!composerFocus || busy) return
    const frame = requestAnimationFrame(() => {
      // A shortcut can open a modal between requesting focus and this frame.
      if (!document.querySelector('[role="dialog"][aria-modal="true"]')) composer.current?.focus({ preventScroll: true })
      setComposerFocus(false)
    })
    return () => cancelAnimationFrame(frame)
  }, [composerFocus, busy, snapshot])
  async function reloadModels() {
    setModels(await request<ModelState>({ type: 'model.list' }))
  }
  const dirty = useRef(new Set<string>())
  const materialWrites = useMaterialWrites(snapshot?.workspace_generation, snapshot?.runtime_epoch)
  const submissions = useRef(new Set<string>())
  const onSubmission = (id: string, pending: boolean) => { if (pending) submissions.current.add(id); else submissions.current.delete(id) }
  const editors = useRef(new Map<string, ViewEditor>())
  const maintenance = useRef<{ token: string | null; releases: (() => void)[]; restore?: boolean; epoch?: string } | null>(null)
  const [detachedDrafts, setDetachedDrafts] = useState<string[]>([])
  const [maintenanceUnknown, setMaintenanceUnknown] = useState(false)
  const replacing = useRef(false)
  const unsettledSurface = useRef<{ taskId: string; actionId: string; releases: (() => void)[] } | null>(null)
  const [surfaceUnknown, setSurfaceUnknown] = useState(false)
  const registerEditor = useCallback((id: string, editor: ViewEditor | null) => { if (editor) editors.current.set(id, editor); else editors.current.delete(id) }, [])
  const onDirty = (id: string, value: boolean) => { if (value) dirty.current.add(id); else dirty.current.delete(id) }
  function canLeave(): boolean { if (maintenance.current) { setError(translate("维护结果尚未确认，输入保持暂停；请先查询原维护结果。")); return false }; if (replacing.current) { setError(translate("正在检查替换提交，请等待结束再切换。")); return false }; if (dirty.current.size) { setError(translate("存在未保存或冲突输入，请等待保存完成或明确处理冲突后再切换任务。")); return false }; return true }
  function releaseMaintenance() {
    for (const release of maintenance.current?.releases.reverse() ?? []) release()
    maintenance.current = null; setMaintenanceUnknown(false); setBusy(false)
  }
  async function queryMaintenance() {
    const state = await request<{ phase: string; reservation: { token: string } | null; restore: { last: { token: string; phase: string } | null } }>({ type: 'maintenance.status' })
    if (state.phase === 'blocked') throw new Error(translate("恢复点控制检查失败，输入保持暂停；不能强制继续"))
    if (['creating', 'restoring', 'collecting'].includes(state.phase)) throw new Error(translate("维护仍在执行，请稍后只查询原结果"))
    if (state.reservation) {
      if (state.reservation.token !== maintenance.current?.token) throw new Error(translate("预约结果尚未关联，输入保持暂停；等待预约过期后查询"))
      await request({ type: 'maintenance.cancel', token: state.reservation.token })
    }
    if (maintenance.current?.restore) {
      if (state.restore.last?.token === maintenance.current.token && state.restore.last.phase === 'completed') await synchronizeRestoredWorkspace()
    }
    releaseMaintenance()
  }
  async function synchronizeRestoredWorkspace() {
    resetRestoredWorkspace()
    await refreshRestoredWorkspace()
  }
  function resetRestoredWorkspace() {
    const unsent = [...composerDrafts.current.values(), text, title].filter(value => value.trim())
    setDetachedDrafts(old => [...new Set([...old, ...unsent])])
    composerDrafts.current.clear(); setComposerLinks(new Map()); selected.current = null; generation.current++; taskQueryGeneration.current++; resetViewPage(0)
    flushSync(() => { installSnapshot(null); setTaskQueue(null); setText(''); setTitle(''); setTab('surface'); setFlowRecord(null); setFlowContent(null); setFlowPractice(null); setFlowAnswer(null) })
    dirty.current.clear(); submissions.current.clear()
  }
  async function refreshRestoredWorkspace() {
    await refresh()
    await reloadModels()
  }
  async function restoreRecovery(point: { id: string; created_at: string; database_sha256: string; task_ids: string[]; schema_version: number; app_version: string }) {
    const expected_workspace = await materialWrites.assertSettled(dirty.current)
    if (maintenance.current || replacing.current || submissions.current.size || busy || (settingsOpen && settingsPage !== 'storage')) throw new Error(translate("正在提交、替换或配置，不能恢复旧数据"))
    maintenance.current = { token: null, releases: [], restore: true, epoch: snapshot?.runtime_epoch }; setBusy(true)
    let submitted = false
    try {
      const entries = [...editors.current.entries()]
      for (const [, editor] of entries) maintenance.current.releases.push(editor.hold())
      const state = await request<{ reservation: { token: string } }>({ type: 'maintenance.begin', expected_workspace, inputs: entries.map(([view_id, editor]) => ({ task_id: editor.taskId, view_id })) })
      const token = state.reservation.token; maintenance.current.token = token
      for (const [, editor] of entries) await editor.save(token)
      if (dirty.current.size) throw new Error(translate("仍有未保存或冲突输入，恢复已阻止"))
      submitted = true
      await request({ type: 'maintenance.restore', token, point_id: point.id, database_sha256: point.database_sha256, inputs_saved: true, confirm_replace_newer_data: true })
      await synchronizeRestoredWorkspace(); releaseMaintenance()
    } catch (error) {
      try { await queryMaintenance() } catch { setMaintenanceUnknown(true); setBusy(false) }
      throw new Error(String(error) + (submitted ? translate("；只查询原恢复结果，不重新执行。") : translate("；本地输入保留。")))
    }
  }
  async function workspaceArchive(preview_id: string | undefined, write: DataWrite) {
    const expected_workspace=await materialWrites.assertSettled(dirty.current)
    if (maintenance.current || replacing.current || submissions.current.size || busy) throw new Error(translate("正在提交或维护，请稍后重试"))
    maintenance.current={token:null,releases:[],restore:!!preview_id,epoch:snapshot?.runtime_epoch}; setBusy(true)
    try {
      const entries=[...editors.current.entries()]
      for (const [,editor] of entries) maintenance.current.releases.push(editor.hold())
      const state=await request<{reservation:{token:string}}>({type:'maintenance.begin',expected_workspace,inputs:entries.map(([view_id,editor])=>({task_id:editor.taskId,view_id}))})
      const token=state.reservation.token; maintenance.current.token=token
      for (const [,editor] of entries) await editor.save(token)
      if (dirty.current.size) throw new Error(translate("请先保存或处理冲突输入"))
      const result=await write(request<{cancelled?:boolean;bytes:number}>(preview_id ? {type:'host.workspace.archive',action:'restore',preview_id,token,confirm_replace:true} : {type:'host.workspace.archive',action:'export',token}))
      if (result.cancelled) await request({type:'maintenance.cancel',token})
      else if (preview_id) resetRestoredWorkspace()
      releaseMaintenance(); return result
    } catch (error) {
      try { await queryMaintenance() } catch { setMaintenanceUnknown(true); setBusy(false) }
      throw error
    }
  }
  async function createRecovery(replace: string | null) {
    const expected_workspace = await materialWrites.assertSettled(dirty.current)
    if (maintenance.current || replacing.current || submissions.current.size || busy || (settingsOpen && settingsPage !== 'storage')) throw new Error(translate("正在提交、替换或配置，请等待结束后再创建恢复点"))
    maintenance.current = { token: null, releases: [] }; setBusy(true)
    let submitted = false
    try {
      const entries = [...editors.current.entries()], active = entries.map(([, editor]) => editor)
      for (const editor of active) maintenance.current.releases.push(editor.hold())
      const state = await request<{ reservation: { token: string } }>({ type: 'maintenance.begin', expected_workspace, inputs: entries.map(([view_id, editor]) => ({ task_id: editor.taskId, view_id })) })
      const token = state.reservation.token; maintenance.current.token = token
      for (const editor of active) await editor.save(token)
      if (dirty.current.size) throw new Error(translate("仍有未保存或冲突输入，未创建恢复点；本地输入保留"))
      submitted = true
      await request({ type: 'maintenance.create', token, inputs_saved: true, replace_id: replace })
      releaseMaintenance()
    } catch (error) {
      try { await queryMaintenance() } catch { setMaintenanceUnknown(true); setBusy(false) }
      // A possibly submitted backup is never replayed; the original status remains queryable.
      throw new Error(String(error) + (submitted ? translate("；只查询原维护结果，不重发创建。") : translate("；输入已保留。")))
    }
  }
  async function collectStaging(operationId?: string, after = 0) {
    const expected_workspace = await materialWrites.assertSettled(dirty.current)
    if (maintenance.current || replacing.current || submissions.current.size || busy || (settingsOpen && settingsPage !== 'storage')) throw new Error(translate("正在提交、替换或配置，不能回收暂存"))
    maintenance.current = { token: null, releases: [] }; setBusy(true)
    let submitted = false, original = operationId
    try {
      const entries = [...editors.current.entries()]
      for (const [, editor] of entries) maintenance.current.releases.push(editor.hold())
      const state = await request<{ reservation: { token: string } }>({ type: 'maintenance.begin', expected_workspace, inputs: entries.map(([view_id, editor]) => ({ task_id: editor.taskId, view_id })) })
      const token = state.reservation.token; maintenance.current.token = token
      for (const [, editor] of entries) await editor.save(token)
      if (dirty.current.size) throw new Error(translate("仍有未保存或冲突输入，暂存回收已阻止"))
      const preview = operationId ? (await request<{ last: any }>({ type: 'maintenance.gc.status', operation_id: operationId })).last : await request<any>({ type: 'maintenance.gc.preview', token, inputs_saved: true, after })
      if (!preview) throw new Error(translate("原 GC 作业不可用"))
      original = preview.id
      const files = preview.items.filter((item: any) => ['pending', 'failed'].includes(item.state))
      if (!confirm(translate("受限暂存回收 · 本人确认\n原作业：{0}\n本批候选文件 {1} 个，候选大小 {2} 字节\n受保护 {3} 项，待核对 {4} 项。每批最多检查 50 个 staging。\n\n只删除再次证明孤立的已登记暂存及对应临时文件。正式材料、历史、数据库、回退副本和恢复点及其资源均保留。预览不是删除许可，变化项会跳过；失败或未到重试时间的项不会强行删除。\n不调用模型、不自动继续新批次。确认{5}？", preview.id, files.length, files.reduce((sum: number, item: any) => sum + item.bytes, 0), preview.protected, preview.reviews, operationId ? translate("重试原未完成项") : translate("回收本批")))) {
        await request({ type: 'maintenance.cancel', token }); releaseMaintenance(); return
      }
      submitted = true
      await request({ type: operationId ? 'maintenance.gc.retry' : 'maintenance.gc.execute', token, operation_id: preview.id, inputs_saved: true, confirm_delete_orphans: true })
      releaseMaintenance()
    } catch (error) {
      let detail = ''
      if (submitted && original) try { const result = await request<any>({ type: 'maintenance.gc.status', operation_id: original }); detail = translate("；原 GC 作业 {0}：{1}，请查询结果，不重发", original, result.error ?? result.last?.phase ?? translate("未知")) } catch { detail = translate("；原 GC 结果未知，不重发") }
      try { await queryMaintenance() } catch { setMaintenanceUnknown(true); setBusy(false) }
      throw new Error(String(error) + detail)
    }
  }
  async function retireReplica(replicaId: string, operationId?: string, mode: 'retry' | 'reauthorize' = 'retry') {
    if (mode === 'reauthorize' && !operationId) throw new Error(translate("重新授权须关联原副本操作"))
    const expected_workspace = await materialWrites.assertSettled(dirty.current)
    if (maintenance.current || replacing.current || submissions.current.size || busy || (settingsOpen && settingsPage !== 'storage')) throw new Error(translate("正在提交、替换或配置，不能退役副本"))
    maintenance.current = { token: null, releases: [] }; setBusy(true)
    let submitted = false, original = operationId, originalAuthorization: string | undefined
    try {
      const entries = [...editors.current.entries()]
      for (const [, editor] of entries) maintenance.current.releases.push(editor.hold())
      const state = await request<{ reservation: { token: string } }>({ type: 'maintenance.begin', expected_workspace, inputs: entries.map(([view_id, editor]) => ({ task_id: editor.taskId, view_id })) })
      const token = state.reservation.token; maintenance.current.token = token
      for (const [, editor] of entries) await editor.save(token)
      if (dirty.current.size) throw new Error(translate("仍有未保存或冲突输入，副本退役已阻止"))
      const preview = mode === 'reauthorize'
        ? await request<ReplicaRetirementStatus>({ type: 'maintenance.replica.reauthorize.preview', token, operation_id: operationId!, inputs_saved: true })
        : operationId ? await request<ReplicaRetirementStatus>({ type: 'maintenance.replica.status', operation_id: operationId }) : await request<ReplicaRetirementStatus>({ type: 'maintenance.replica.preview', token, replica_id: replicaId, inputs_saved: true })
      original = preview.id
      const authorization = mode === 'reauthorize' ? preview.reauthorization : null
      if (mode === 'reauthorize' && (preview.id !== operationId || !authorization || authorization.state !== 'preview')) throw new Error(translate("重新授权预览未关联原操作，清理已阻止"))
      originalAuthorization = authorization?.id
      const files = authorization?.files ?? preview.files
      const confirmation = authorization
        ? translate("副本清理重新授权 · 本人确认\n原操作：{0}\n新授权：{1}\n本次剩余 {2} 个数据库文件，总大小 {3} 字节。\n\n当前数据已切换，原清理需要新的确认。旧票据、已完成进度和累计 {4} 次尝试均保留。\n确认后先保存新授权，再续办原操作一次。再次部分失败后，需要重新预览和明确确认。\n此副本永远不可再选择或恢复。不删除正式资源，不恢复其他执行或删除权限，不调用模型。\n确认重新授权并续办原清理？", preview.id, authorization.id, files.length, files.reduce((total, file) => total + file.bytes, 0), preview.attempt)
        : translate("副本退役 · 本人确认\n原操作：{0}\n仅处理这一个已核验副本的 {1} 个数据库文件，总大小 {2} 字节。\n\n确认后此副本永远不可再选择或恢复。先持久退役，再删除数据库文件组，全部删除并登记后才解除其独占保护。部分失败保留保护，只能明确重试原操作。\n当前代际、故障回退依赖及有效恢复点不在范围；不废止有效点，不删除正式资源，不调用模型，不等于安全擦除。\n确认{3}？", preview.id, files.length, files.reduce((total, file) => total + file.bytes, 0), operationId ? translate("重试原副本退役") : translate("退役此副本"))
      if (!confirm(confirmation)) {
        await request({ type: 'maintenance.cancel', token }); releaseMaintenance(); return
      }
      submitted = true
      if (authorization) await request({ type: 'maintenance.replica.reauthorize.confirm', token, operation_id: preview.id, authorization_id: authorization.id, inputs_saved: true, confirm_reauthorize_replica: true })
      else await request({ type: operationId ? 'maintenance.replica.retry' : 'maintenance.replica.execute', token, operation_id: preview.id, inputs_saved: true, confirm_retire_replica: true })
      releaseMaintenance()
    } catch (error) {
      let detail = ''
      if (submitted && original) try { const result = await request<ReplicaRetirementStatus>({ type: 'maintenance.replica.status', operation_id: original, ...(originalAuthorization ? { authorization_id: originalAuthorization } : {}) }); detail = translate("；原副本操作 {0}：{1}{2}，仅查询，不重发", original, result.phase, originalAuthorization ? translate("，原授权 {0}：{1}", originalAuthorization, result.reauthorization?.state === 'confirmed' ? translate("已明确确认") : result.reauthorization?.state === 'preview' ? translate("尚未确认") : translate("未知")) : '') } catch { detail = translate("；原副本结果未知，不重发") }
      try { await queryMaintenance() } catch { setMaintenanceUnknown(true); setBusy(false) }
      throw new Error(String(error) + detail)
    }
  }
  async function collectResource(operationId: string, retry = false) {
    const expected_workspace = await materialWrites.assertSettled(dirty.current)
    if (maintenance.current || replacing.current || submissions.current.size || busy || (settingsOpen && settingsPage !== 'storage')) throw new Error(translate("正在提交、替换或配置，不能回收正式资源"))
    maintenance.current = { token: null, releases: [] }; setBusy(true)
    let submitted = false, original = operationId
    try {
      const entries = [...editors.current.entries()]
      for (const [, editor] of entries) maintenance.current.releases.push(editor.hold())
      const state = await request<{ reservation: { token: string } }>({ type: 'maintenance.begin', expected_workspace, inputs: entries.map(([view_id, editor]) => ({ task_id: editor.taskId, view_id })) })
      const token = state.reservation.token; maintenance.current.token = token
      for (const [, editor] of entries) await editor.save(token)
      if (dirty.current.size) throw new Error(translate("仍有未保存或冲突输入，正式资源回收已阻止"))
      const preview = retry ? await request<any>({ type: 'maintenance.resource.status', operation_id: operationId }) : await request<any>({ type: 'maintenance.resource.preview', token, operation_id: operationId, inputs_saved: true })
      original = preview.id
      if (!confirm(translate("正式资源回收 · 本人确认\n资源：{0}\n资源 ID：{1}\n原操作：{2}\n大小：{3} 字节\n\n只处理这一项来源明确、全部保护已解除的正式资源，不包含临时文件。确认后资源不可再关联或恢复；先持久退役，再删除文件并同步、登记，最后清理元数据。失败保留原阶段，仅明确重试原操作。\n不会删除共享、历史、staging、有效恢复点或保留副本保护的资源；不主动废止有效点，不强制处理损坏资源，不等于安全擦除。\n确认{4}？", preview.display_name, preview.resource_id, preview.id, preview.bytes, retry ? translate("继续原资源收尾") : translate("回收此正式资源")))) {
        await request({ type: 'maintenance.cancel', token }); releaseMaintenance(); return
      }
      submitted = true
      await request({ type: retry ? 'maintenance.resource.retry' : 'maintenance.resource.execute', token, operation_id: preview.id, inputs_saved: true, confirm_retire_resource: true })
      releaseMaintenance()
    } catch (error) {
      let detail = ''
      if (submitted && original) try { const result = await request<any>({ type: 'maintenance.resource.status', operation_id: original }); detail = translate("；原资源操作 {0}：{1}，仅查询，不重发", original, result.phase) } catch { detail = translate("；原资源结果未知，不重发") }
      try { await queryMaintenance() } catch { setMaintenanceUnknown(true); setBusy(false) }
      throw new Error(String(error) + detail)
    }
  }
  async function completeSurface(update: Snapshot['surface_updates'][number], confirmDiscard = false) {
    if (!snapshot || replacing.current || update.reset_requires_confirmation !== confirmDiscard) return
    const taskId = snapshot.task.id, releases: (() => void)[] = []
    const change = update.request as { input: { operations: { type: string; view_id?: string }[] } }
    let submitted = false, settled = false
    replacing.current = true; setBusy(true); setError('')
    try {
      const targets = change.input.operations.some(op => op.type === 'layout.set') ? snapshot.views.map(view => view.id) : change.input.operations.filter(op => op.type === 'view.replace' || op.type === 'view.remove').map(op => op.view_id!)
      const active = targets.map(id => editors.current.get(id)).filter((editor): editor is ViewEditor => !!editor)
      for (const editor of active) releases.push(editor.hold())
      for (const editor of active) await editor.save()
      if (targets.some(id => dirty.current.has(id))) throw new Error(translate("目标 View 仍有未保存输入，替换已阻止"))
      submitted = true
      await request({ type: 'surface.respond', task_id: taskId, action_id: update.action_id, proceed: true, confirm_discard: confirmDiscard })
      const next = await request<Snapshot>({ type: 'task.snapshot', task_id: taskId, view_offset: viewOffset.current })
      flushSync(() => { if (selected.current === taskId) installSnapshot(next) })
      settled = true
    } catch (e) {
      setError(String(e))
      if (!submitted) {
        try { await request({ type: 'surface.respond', task_id: taskId, action_id: update.action_id, proceed: false, confirm_discard: false }) } catch { /* Only cancel a proposal never sent for commit. */ }
        settled = true
      } else {
        try { settled = await synchronizeSurfaceOutcome(taskId, update.action_id) }
        catch { setError(translate("原替换结果查询失败，输入继续暂停。请查询原动作。")) }
      }
    } finally {
      if (settled) { for (const release of releases.reverse()) release(); replacing.current = false }
      else { unsettledSurface.current = { taskId, actionId: update.action_id, releases }; setSurfaceUnknown(true) }
      setBusy(false)
    }
  }
  async function changeViewPage(offset: number) {
    if (!snapshot || busy || replacing.current || maintenance.current) return
    const taskId = snapshot.task.id, gen = generation.current, releases: (() => void)[] = []
    const turn = ++navigation.current
    setBusy(true); setError('')
    try {
      const active = [...editors.current.values()].filter(editor => editor.taskId === taskId)
      for (const editor of active) releases.push(editor.hold('page'))
      for (const editor of active) await editor.save()
      if (dirty.current.size) throw Error(translate("当前页仍有未保存输入，请先处理冲突"))
      const next = await request<Snapshot>({ type: 'host.views.page', task_id: taskId, offset, expected_revision: snapshot.surface.revision })
      flushSync(() => { if (generation.current === gen && navigation.current === turn) installSnapshot(next) })
    } catch (error) { setError(String(error)) }
    finally { releases.reverse().forEach(release => release()); setBusy(false) }
  }
  async function synchronizeSurfaceOutcome(taskId: string, actionId: string): Promise<boolean> {
    const outcome = await surfaceOutcome(taskId, actionId)
    const next = await request<Snapshot>({ type: 'task.snapshot', task_id: taskId, view_offset: viewOffset.current })
    flushSync(() => { if (selected.current === taskId) installSnapshot(next) })
    setError(outcome.error)
    return outcome.settled
  }
  async function querySurfaceOutcome() {
    const pending = unsettledSurface.current
    if (!pending || busy) return
    setBusy(true)
    try {
      if (!await synchronizeSurfaceOutcome(pending.taskId, pending.actionId)) return
      for (const release of pending.releases.reverse()) release()
      unsettledSurface.current = null; replacing.current = false; setSurfaceUnknown(false)
    } catch { setError(translate("原替换结果查询失败，输入继续暂停。请查询原动作。")) }
    finally { setBusy(false) }
  }
  const selected = useRef<string | null>(null)
  const onQueueChange = useCallback((state: RequestQueueState) => {
    if (state.taskId === selected.current) setTaskQueue(state)
  }, [])
  const generation = useRef(0)
  const navigation = useRef(0)
  const syncQuery = useRef(0)
  const viewOffset = useRef(0)
  const syncState = useRef<{ task: string; cursor: SyncCursor & { view_offset: number }; snapshot: Snapshot } | null>(null)
  const openedFromArchive = useRef(false)
  function resetViewPage(offset: number) {
    viewOffset.current = offset
    syncQuery.current++
    syncState.current = null
  }
  function installSnapshot(next: Snapshot | null) {
    const previous = installedSnapshot.current
    if (next && previous?.task.id === next.task.id && previous.runtime_epoch === next.runtime_epoch) {
      if (previous.task.revision > next.task.revision || previous.surface.revision > next.surface.revision) return
      if (previous.views.some(view => { const other = next.views.find(v => v.id === view.id); return other && (view.revision > other.revision || view.state_revision > other.state_revision) })) return
    }
    if (previous && (!next || previous.task.id !== next.task.id || previous.runtime_epoch !== next.runtime_epoch
      || previous.workspace_generation !== next.workspace_generation)) { setMaterialTarget(undefined); setSourceTarget(undefined) }
    const offset = next?.view_page?.offset ?? 0
    if (viewOffset.current !== offset) resetViewPage(offset)
    if (next && (!previous || draftKey(previous) !== draftKey(next))) {
      if (previous && !latestComposerText.current.trim()) composerDrafts.current.delete(draftKey(previous))
      if (previous && previous.task.id === next.task.id && previous.agent_thread !== next.agent_thread) {
        setAgentTarget(null); setQueueTarget(null); selectExercise(undefined)
      }
      if (previous && latestComposerText.current.trim()) {
        composerDrafts.current.set(draftKey(previous), latestComposerText.current)
        if (next.workspace_generation !== previous.workspace_generation) setDetachedDrafts(old => [...new Set([...old, latestComposerText.current])])
      }
      setText(composerDrafts.current.get(draftKey(next)) ?? '')
    }
    if (previous?.agent_threads && next?.agent_threads && next.task.id === previous.task.id && next.workspace_generation === previous.workspace_generation) {
      const retained = new Set(next.agent_threads.map(item => item.id))
      for (const item of previous.agent_threads) {
        if (retained.has(item.id)) continue
        const key = draftKey({...previous, agent_thread:item.id})
        composerDrafts.current.delete(key)
        setComposerLinks(old => { const links = new Map(old); links.delete(key); return links })
        clearThreadDraft(next.task.id, item.id)
      }
    }
    if (next?.workspace_generation) {
      setSubmissionWorkspace(next.workspace_generation, next.runtime_epoch)
      setDraftWorkspace(next.workspace_generation)
    }
    installedSnapshot.current = next
    setSnapshot(next)
  }
  async function refreshTasks(restart = true): Promise<void> {
    const taskQuery = ++taskQueryGeneration.current, name = taskFilter.current
    let cursor: string | undefined; const list: TaskListItem[] = []
    do {
      const page = await readTaskPage(false, name, cursor).catch(async error => {
        if (taskQuery === taskQueryGeneration.current && cursor && restart && error.code === 'INVALID_CURSOR') {
          await refreshTasks(false)
          return null
        }
        if (taskQuery === taskQueryGeneration.current) throw error
        return null
      })
      if (!page || taskQuery !== taskQueryGeneration.current) return
      list.push(...page.items); cursor = page.next_cursor ?? undefined
      if (!cursor || list.length >= taskPageLimit.current) setTaskOrder(page.order_revision && !name.trim() ? { revision: page.order_revision, next: page.next_in_group ?? null } : undefined)
    } while (cursor && list.length < taskPageLimit.current)
    setTasks(list); setTaskCursor(cursor ?? null)
  }
  async function refresh() {
    const taskId = selected.current, gen = generation.current, query = ++syncQuery.current, offset = viewOffset.current
    await refreshTasks()
    setConnected(true)
    const current = () => generation.current === gen && query === syncQuery.current
    if (taskId && current()) {
      const state = syncState.current?.task === taskId && syncState.current.cursor.view_offset === offset ? syncState.current : null
      let reply = await request<SyncReply>({ type: 'sync.subscribe', task_id: taskId, view_offset: offset, ...(state ? { after: state.cursor } : {}) })
      if (!current()) return
      let next = applySync(state?.snapshot ?? null, state?.cursor ?? null, reply)
      if (!next) { reply = await request<SyncReply>({ type: 'sync.subscribe', task_id: taskId, view_offset: offset }); next = reply.snapshot ?? null }
      if (current() && next) { syncState.current = { task: taskId, cursor: { runtime_epoch: reply.runtime_epoch, cache_generation: reply.cache_generation, sequence: reply.sequence, view_offset: offset }, snapshot: next }; installSnapshot(next) }
    }
  }
  function changeSelection(taskId: string | null, archived = false) {
    if (installedSnapshot.current) composerDrafts.current.set(draftKey(installedSnapshot.current), latestComposerText.current)
    generation.current++; selected.current = taskId; openedFromArchive.current = archived; resetViewPage(0)
    installSnapshot(null); setTaskQueue(null); setAgentTarget(null); setQueueTarget(null); setFlowRecord(null); setFlowContent(null); setFlowPractice(null); setFlowAnswer(null); setText(''); setTab('auto'); setError('')
    if (taskId) workspace.current?.showContent()
  }
  async function select(taskId: string, destination?: 'learning' | 'answers') {
    if (organizing.current?.archiveTaskId === taskId || !canLeave()) return
    changeSelection(taskId, tasks.some(item => item.id === taskId && item.archived))
    if (destination) { setRecordTask(''); navigateTab(destination) }
    try { await refresh() } catch (e) { setError(String(e)); setConnected(false) }
  }
  const leaveArchivedTask = useEffectEvent(() => {
    if (!snapshot || snapshot.task.id !== selected.current) return
    if (!snapshot.task_archived) { openedFromArchive.current = false; return }
    if (openedFromArchive.current || busy || organizing.current || submissions.current.size || maintenance.current || replacing.current || dirty.current.size) return
    changeSelection(null)
    setOrganizationFeedback({ error: false, text: translate("任务已归档") })
  })
  useEffect(() => {
    leaveArchivedTask()
    // Draft writes may settle without rendering App. Retry only while viewing a newly archived task.
    if (!snapshot?.task_archived || openedFromArchive.current || selected.current !== snapshot.task.id) return
    const retry = setInterval(leaveArchivedTask, 300)
    return () => clearInterval(retry)
  }, [snapshot?.task.id, snapshot?.task_archived, busy])
  function closeTaskFilter() {
    setFilterOpen(false)
    if (filter) changeTaskFilter('')
    taskDirectoryButton.current?.focus()
  }
  function changeTaskFilter(name: string) {
    taskFilter.current = name
    taskQueryGeneration.current++
    setTaskOrder(undefined)
    taskPageLimit.current = 50
    setFilter(name); setTaskCursor(null)
  }
  async function organizeTask(task: TaskListItem, field: 'pinned' | 'archived', button: HTMLButtonElement) {
    if (organizing.current) return
    const value = !task[field]
    const pending = { archiveTaskId: field === 'archived' && value ? task.id : null }
    const closesCurrent = pending.archiveTaskId === task.id && selected.current === task.id
    if (closesCurrent && (busy || !canLeave())) return
    organizing.current = pending; setOrganization(pending); setOrganizationFeedback(null)
    try {
      await request({ type: 'host.task.organize', task_id: task.id, field, value })
      if (closesCurrent && selected.current === task.id && canLeave()) changeSelection(null)
      if (field === 'archived' && button === document.activeElement) taskDirectoryButton.current?.focus()
      if (field === 'pinned' && button === document.activeElement) movedTaskButton.current = button
      taskQueryGeneration.current++; taskPageLimit.current = field === 'archived' ? 50 : taskPageLimit.current
      await refreshTasks()
      setOrganizationFeedback({ error: false, text: field === 'archived' ? (value ? translate("任务已归档") : translate("任务已恢复到任务列表")) : (value ? translate("任务已置顶") : translate("已取消置顶")) })
    } catch (error) {
      setOrganizationFeedback({ error: true, text: translate("任务整理状态未能更新：{0}", String(error)) })
    } finally { organizing.current = null; setOrganization(null) }
  }
  useEffect(() => {
    const timer = setTimeout(() => { void refreshTasks().catch(e => setError(String(e))) }, 150)
    return () => clearTimeout(timer)
  }, [filter])
  function newTask() { if (!busy && canLeave()) { taskNameComposing.current = false; setSettingsOpen(false); setCreationError(''); setCreating(true) } }
  async function settings(page?: SettingsPage) {
    setCreating(false); if (page) setSettingsPage(page); setSettingsOpen(true)
    try { await reloadModels() } catch (e) { setError(String(e)) }
  }
  useEffect(() => { void refresh().catch(e => setError(String(e))); void reloadModels().catch(() => {}) }, [])
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || document.querySelector('[role=dialog]')) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n' && !creating && !settingsOpen && !exportOpen) { event.preventDefault(); newTask() }
      if ((event.metaKey || event.ctrlKey) && event.key === ',' && !creating && !settingsOpen && !exportOpen) { event.preventDefault(); settings() }
    }
    document.addEventListener('keydown', keyboard)
    return () => document.removeEventListener('keydown', keyboard)
  }, [creating, settingsOpen, busy, exportOpen])
  useEffect(() => {
    const directoryOnly = !snapshot && !settingsOpen
    const executing = snapshot?.runs.some(r => ['running', 'waiting'].includes(r.state))
    let inFlight = false
    const interval = setInterval(() => {
      if (inFlight) return
      inFlight = true
      const sync = directoryOnly ? refreshTasks() : Promise.all([refresh(), reloadModels()])
      void sync.catch(error => setError(String(error))).finally(() => { inFlight = false })
    }, executing || settingsOpen ? 300 : directoryOnly ? 2000 : 1000)
    return () => clearInterval(interval)
  }, [settingsOpen, snapshot?.task.id, snapshot?.runs[0]?.state])
  async function act(input: HostRequest) {
    setBusy(true); setError('')
    try {
      await request(input)
      await refresh()
      if (input.type !== 'host.messages.thread') await reloadModels()
      return true
    } catch (e) { setError(String(e)); return false } finally { setBusy(false) }
  }
  const run = snapshot?.runs.find(item => item.state === 'running')
    ?? snapshot?.runs.find(item => item.state === 'waiting' && item.wait_reason !== 'ending_cleanup')
    ?? snapshot?.runs.find(item => item.state === 'queued')
  const taskState = (task: Task) => taskStatus(snapshot?.task.id === task.id ? snapshot.task : task, snapshot, taskQueue)
  const currentListTask = tasks.find(task => task.id === snapshot?.task.id)
  const reviewCount = snapshot ? snapshot.surface_updates.filter(update => update.reset_requires_confirmation).length + snapshot.approvals.filter(p => p.decision === 'pending' && p.validity === 'valid' && p.handling === 'awaiting_human').length : 0
  const checkedSurfaces = useRef(new Set<string>())
  useEffect(() => {
    const updates = snapshot?.surface_updates ?? []
    const seen = checkedSurfaces.current
    for (const id of seen) if (!updates.some(update => update.action_id === id)) seen.delete(id)
    if (!snapshot || selected.current !== snapshot.task.id || busy || replacing.current || maintenance.current || settingsOpen) return
    const next = updates.find(update => !update.reset_requires_confirmation && !seen.has(update.action_id))
    if (next) { seen.add(next.action_id); void completeSurface(next) }
  }, [snapshot, busy, settingsOpen])
  const filteredTasks = tasks.filter(t => t.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()))
  const orderEntry = useTaskOrder(filteredTasks, !organizationPending ? taskOrder : undefined, refreshTasks,
    (text, error = false) => setOrganizationFeedback({ text, error }))
  const handouts = snapshot?.views.filter(isReadingHandout) ?? []
  function invalidateNavigation() { navigation.current++ }
  function navigateTab(tab: WorkspaceTab, practice?: FormLocation, showContent = true) {
    invalidateNavigation()
    setSourceTarget(undefined)
    setFlowPractice(practice ?? null)
    setTab(tab)
    if (showContent) workspace.current?.showContent()
  }
  function openLearning() {
    if (!canLeave()) return
    navigateTab('learning')
  }
  function openPublished() {
    if (!canLeave()) return
    setError(''); setFlowContent(null); navigateTab('surface')
    requestAnimationFrame(() => document.getElementById('tab-surface')?.focus())
  }
  function locateFeedbackRequest(id: string) {
    if (!canLeave()) return
    setQueueTarget({ key: flowKey, id }); workspace.current?.showAgent()
  }
  async function openRequestAction(action: RequestAction, source: FlowSummary) {
    if (!snapshot || !canLeave()) throw Error('Workspace busy')
    const task_id = snapshot.task.id, epoch = snapshot.runtime_epoch, key = flowKey
    const isCurrent = beginLearningNavigation(), workspaceGeneration = snapshot.workspace_generation
    const active = () => isCurrent() && navigator.onLine && !document.hidden
    const assertActive = () => { if (!active()) throw Error('Workspace changed') }
    assertActive()
    const locator: FlowTarget = action.kind === 'approval' ? { kind: 'approval', id: action.id }
      : action.kind === 'practice' ? { kind: 'wait', id: action.id }
      : action.kind === 'clarification' ? { kind: 'message', id: action.id }
      : ['action','call','content','surface','tool'].includes(action.kind) ? { kind: 'operation', id: action.id }
      : action.kind === 'history' || action.kind === 'message' ? { kind: action.kind, id: action.id }
      : action.kind === 'material' || action.kind === 'form-feedback' ? { kind: 'message', id: action.id }
      : { kind: 'request', id: source.request_id }
    const check = await request<FlowDetail>({ type: 'host.execution.flow', task_id, mode: 'locate', target: locator })
    assertActive()
    if (check.runtime_epoch !== epoch || check.task_id !== task_id || check.request.request_id !== source.request_id) throw Error('Execution changed')
    if (action.kind === 'approval') {
      if (check.located_todo?.kind !== 'approval' || !check.approval_summary) throw Error('Approval changed')
      if (installedSnapshot.current?.approvals.some(item => item.id === action.id && item.decision === 'pending' && item.validity === 'valid' && item.handling === 'awaiting_human')) {
        setAgentTarget({ key, target: { approvalId: action.id, messageId: source.message_id } }); workspace.current?.showAgent()
      } else {
        setFlowRecordStatus(''); setFlowRecord({ key, action, source: check.request, approval: check.approval_summary })
      }
    } else if (action.kind === 'form-feedback') {
      if (check.located_result?.kind !== 'form-feedback' || check.located_result.id !== action.id || check.located_result.answer_id !== action.answer_id) throw Error('Feedback changed')
      setFlowAnswer({ key, answerId: action.answer_id, feedbackId: action.id }); navigateTab('answers')
    } else if (action.kind === 'clarification' || action.kind === 'message') {
      if (action.kind === 'clarification' && check.located_todo?.kind !== 'clarification') throw Error('Clarification changed')
      setAgentTarget({ key, target: { messageId: action.id } }); workspace.current?.showAgent()
    } else if (action.kind === 'practice') {
      if (check.located_todo?.kind !== 'practice' || check.located_todo.intent_key !== action.intent_key) throw Error('Practice changed')
      const next = await request<Snapshot>({ type: 'host.views.locate', task_id, view_id: action.view_id, revision: action.revision })
      assertActive()
      if (next.task.id !== task_id || next.runtime_epoch !== epoch || next.workspace_generation !== workspaceGeneration || !canLeave()) throw Error('Workspace changed')
      installSnapshot(next)
      navigateTab('surface', { key, target: action })
    } else if (action.kind === 'material') {
      if (!canLeave()) return
      const fragment = await request<import('../../shared/learning-presentation').LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: action.document_id, version: action.version })
      assertActive()
      if (fragment.version !== action.version || !fragment.blocks.length || action.block_id && !fragment.blocks.some(block => block.id === action.block_id)) throw Error('Material version changed')
      setMaterialTarget({ task: task_id, location: { documentId: action.document_id, version: action.version, blockId: action.block_id } })
      navigateTab('learning')
    } else if (action.kind === 'history') {
      const version = await request<PublishedFlowContent>({ type: 'host.learning.view', task_id, history_id: action.id, revision: action.version })
      assertActive()
      if (version.runtime_epoch !== epoch || version.task_id !== task_id || version.id !== action.id || version.revision !== action.version) throw Error('Version changed')
      setFlowContent(version); navigateTab('published-version')
    } else if (action.kind === 'surface') {
      workspace.current?.showAgent()
      requestAnimationFrame(() => document.getElementById(`approval-${action.id}`)?.focus())
    } else {
      setFlowRecordStatus(''); setFlowRecord({ key, action, source: check.request, operation: check.content_operation })
    }
  }
  async function checkFlowRecord(decision?: 'approve' | 'deny') {
    if (!snapshot || !flowRecord || flowRecordPending || flowRecord.key !== flowKey || !navigator.onLine) return
    const { task: { id: task_id }, runtime_epoch } = snapshot, { key, action, source } = flowRecord
    const navigationGeneration = generation.current
    const active = () => generation.current === navigationGeneration && selected.current === task_id && installedSnapshot.current?.runtime_epoch === runtime_epoch && navigator.onLine && !document.hidden
    setFlowRecordPending(true); setFlowRecordStatus('')
    try {
      const current = await request<FlowDetail>({ type: 'host.execution.flow', task_id, mode: 'locate', target: { kind: decision ? 'approval' : 'operation', id: action.id } })
      if (!active() || current.runtime_epoch !== runtime_epoch || current.request.request_id !== source.request_id) return
      if (decision && current.located_todo?.kind === 'approval') {
        await request({ type: 'approval.decide', task_id, approval_id: action.id, decision })
        if (active()) { setFlowRecord(null); await refresh() }
      } else if (!decision && current.content_operation) {
        setFlowRecord(old => old?.key === key && old.action.id === action.id ? { ...old, operation: current.content_operation } : old)
      }
    } catch (error) {
      if (!active()) return
      const code = (error as { code?: string }).code
      if (['APPROVAL_EXPIRED', 'APPROVAL_INVALID', 'EXECUTION_FLOW_UNAVAILABLE'].includes(code ?? '')) {
        setFlowRecordStatus(decision ? translate("该审批已处理、过期或失效。") : translate("该操作在当前工作区不可用。"))
        setFlowRecord(old => old?.key === key && old.action.id === action.id ? { ...old, approval: undefined, operation: undefined } : old)
      } else setFlowRecordStatus(translate("暂时无法读取原记录。"))
    } finally { setFlowRecordPending(false) }
  }
  useEffect(() => {
    const practice = flowPractice?.key === flowKey ? flowPractice.target : null
    if (tab !== 'surface' || !practice) return
    const wrapper = document.getElementById(`content-${practice.view_id}`), shadow = wrapper?.querySelector('[data-managed-root]')?.shadowRoot
    const view = snapshot?.views.find(view => view.id === practice.view_id && view.revision === practice.revision), link = view?.bundle.behaviors.find(behavior => behavior.type === 'submit' && behavior.form_id === practice.form_id)
    if (!view) return
    const button = link ? shadow?.getElementById(`v-${practice.view_id}-${link.element_id}`) : null
    ;(button ?? wrapper)?.scrollIntoView({ block: 'nearest' }); button?.focus({ preventScroll: true })
  }, [tab, flowPractice, flowKey])
  const activeFlowPractice = flowPractice?.key === flowKey && 'intent_key' in flowPractice.target ? flowPractice.target : undefined
  const resumedSource = sourceTarget?.key === flowKey ? sourceTarget.value : undefined
  useEffect(() => {
    if (resumedSource && tab === 'resources') document.getElementById('resumed-source')?.focus()
  }, [resumedSource, tab])
  const materialRevision = snapshot?.records.filter(record => ['material.imported','material.removed','library.bound','library.unbound'].includes(record.kind)).at(-1)?.id
  const draftLinks = snapshot && composerLinks.get(draftKey(snapshot))
  const selectedForTask = selectedExercise?.task === snapshot?.task.id ? selectedExercise?.item : undefined
  const writableTask = snapshot?.task.state === 'active' && !snapshot.task_archived
  const modelControls = <AgentModelControls key={JSON.stringify([snapshot?.workspace_generation,snapshot?.runtime_epoch,snapshot?.task.id,snapshot?.agent_thread,modelId,available.find(item => item.id === modelId)?.revision])} models={available} channels={models.channels}
    snapshot={snapshot} modelId={modelId} select={setModelId}
    locked={savingLevel || settingsBusy || busy} manage={() => void settings('models')} change={async (model, level) => {
      setSavingLevel(true)
      try {
        await request({ type: 'model.thinking', model_id: model.id, expected_revision: model.revision, thinking_mode: level })
        await reloadModels()
      } catch (error) { setError(modelErrorMessage(error)) } finally { setSavingLevel(false) }
    }} />
  const requestComposer = snapshot && <div className="learning-input agent-learning-input">
      {snapshot.task_archived && <p className="learning-input-note">{translate("已归档 · 恢复任务后可继续提问。")}</p>}
      {selectedForTask && <MaterialExercisePane key={`${flowKey}:${questionKey(selectedForTask.question)}`} task={snapshot.task.id} selected={selectedForTask} modelId={modelId}
        active={writableTask} cursor={snapshot.harness?.cursor} close={() => { selectExercise(undefined); focusComposer() }} />}
      <RequestComposer key={`${flowKey}:${snapshot.agent_thread}`} hidden={!!selectedForTask} epoch={snapshot.runtime_epoch} isCurrent={() => installedSnapshot.current?.task.id === snapshot.task.id && installedSnapshot.current.runtime_epoch === snapshot.runtime_epoch && installedSnapshot.current.agent_thread === snapshot.agent_thread} currentMaterial={readingMaterial?.key === flowKey ? readingMaterial.material : undefined} materialRevision={materialRevision} clarificationId={draftLinks?.clarification} clearClarification={() => editComposerLinks(snapshot.task.id, { clarification: undefined })}
        thread={snapshot.agent_thread} materialDrafts={draftLinks?.material} clearMaterialFocus={item => editComposerLinks(snapshot.task.id, previous => ({ material: item ? previous.material?.filter(entry => entry !== item) : undefined }))}
        noteDrafts={draftLinks?.notes} clearNote={id => editComposerLinks(snapshot.task.id, previous => ({ notes: id ? previous.notes?.filter(entry => entry.id !== id) : undefined }))}
        taskId={snapshot.task.id} active={writableTask} text={text} setText={setText} modelId={modelId} busy={busy || savingLevel} run={run?.id} composer={composer} onDirty={onDirty} materialWrites={materialWrites} refresh={async () => { await refresh(); await reloadModels() }} recoveryId={queueTarget?.key === flowKey ? queueTarget.id : undefined} onRecovery={id => setQueueTarget(id ? {key: flowKey, id} : null)} onQueueChange={onQueueChange} guidance={draftLinks?.guidance} setGuidance={models.features?.learning_harness ? selection => selectGuidance(snapshot.task.id, selection) : undefined} onAccepted={() => {
        if (installedSnapshot.current?.task.id !== snapshot.task.id || installedSnapshot.current.runtime_epoch !== snapshot.runtime_epoch || liveTab.current !== tab || !canLeave()) return
        if (tab !== 'answers') navigateTab('learning', undefined, false)
      }}>{modelControls}</RequestComposer>
    </div>
  function openMaterial(location: MaterialLocation) {
    if (!snapshot || !canLeave()) return
    setMaterialTarget({ task: snapshot.task.id, location })
    if (location.quiz) { setRecordTask(''); setFlowAnswer(null); navigateTab('answers') }
    else navigateTab('learning')
  }
  function beginLearningNavigation(current?: () => boolean) {
    const turn = ++navigation.current, selection = generation.current
    return () => !!snapshot && turn === navigation.current && selection === generation.current &&
      snapshot.task.id === selected.current && snapshot.runtime_epoch === installedSnapshot.current?.runtime_epoch &&
      snapshot.workspace_generation === installedSnapshot.current?.workspace_generation && (!current || current())
  }
  function beginLocate(current: () => boolean) {
    const active = beginLearningNavigation(current)
    return async (point: LearningResume, review?: { plan_id: string; revision: number }) => {
      if (!snapshot || !active()) return false
      const task_id = snapshot.task.id, question = point.material_question, transfer = point.transfer_question
      const selection = point.selection?.kind === 'new' ? point.selection : undefined
      if (selection?.question) {
        const target = selection.question
        const next = await request<Snapshot>({ type: 'host.views.locate', task_id, view_id: target.view_id, revision: target.revision })
        if (!active() || !canLeave() || next.task.id !== task_id || next.runtime_epoch !== snapshot.runtime_epoch ||
          next.workspace_generation !== snapshot.workspace_generation || !next.views.some(view => view.id === target.view_id &&
            view.revision === target.revision && !view.presentation.error && view.bundle.forms.some(form => form.id === target.form_id))) return false
        installSnapshot(next)
        if (installedSnapshot.current !== next) return false
        navigateTab('surface', { key: flowKey, target })
        return true
      }
      if (selection?.source) {
        const value = await request<LearningSource>({ type: 'host.learning.continuity', task_id, object_id: point.object_id,
          ...(review ? { action: 'review.source', ...review } : { action: 'resume.source' }) })
        if (!active() || !canLeave()) return false
        navigateTab('resources')
        setSourceTarget({ key: flowKey, value })
        return true
      }
      const page = !question && !transfer && point.origin_request_id ? await request<LearningMaterialPage>({ type: 'host.learning.materials', task_id, request_id: point.origin_request_id }) : undefined
      if (!active()) return false
      const material = page?.materials[0]
      if (transfer || question || material) {
        if (!canLeave()) return false
        const location = transfer ? { transfer } : question ? { documentId: question.document_id, blockId: question.block_id, questionRevision: question.question_revision } : { documentId: material!.document_id }
        setMaterialTarget({ task: task_id, location }); navigateTab('learning')
      } else if (point.origin_message_id) {
        setAgentTarget({ key: flowKey, target: { messageId: point.origin_message_id } }); workspace.current?.showAgent()
      } else return false
      return true
    }
  }
  async function openLearningPage(page: NonNullable<TaskMessage['learning_page']>) {
    if (!snapshot || !canLeave()) return
    const task_id = snapshot.task.id, active = beginLearningNavigation()
    try {
      const version = await request<PublishedFlowContent>({ type: 'host.learning.view', task_id, history_id: page.history_id, revision: page.revision })
      if (!active() || !canLeave()) return
      setFlowContent(version); navigateTab('published-version')
    } catch (error) { if (active()) setError(String(error)) }
  }
  const intake = <LibraryIntake task={snapshot?.task.id} enabled={!busy && (!snapshot || writableTask)} writes={materialWrites} report={setError} open={() => {
    if (tab !== 'resources' && !canLeave()) return false
    navigateTab('resources'); return true
  }} />
  return <MessageComposer.Provider value={snapshot ? {
    link: draftLinks?.message,
    clear: () => editComposerLinks(snapshot.task.id, { message: undefined }),
    locate: messageId => setAgentTarget({ key: flowKey, target: { messageId } }),
    choose: writableTask && !busy ? (message, prompt) => {
      const edit = message.role === 'user'
      if (edit && latestComposerText.current && latestComposerText.current !== message.text) {
        setError(translate("输入框里还有草稿，请先发送或清空后再编辑。")); focusComposer(); return
      }
      selectExercise(undefined)
      editComposerLinks(snapshot.task.id, { material: undefined, clarification: undefined, guidance: undefined,
        message: { id: message.id, kind: edit ? 'edit' : 'quote', preview: message.text.slice(0, 120) } })
      if (edit) setText(message.text)
      else if (prompt) setText([latestComposerText.current, prompt].filter(Boolean).join('\n'))
      focusComposer()
    } : undefined
  } : null}><SubmissionWorkspace.Provider value={{ epoch: snapshot?.runtime_epoch ?? '', generation: snapshot?.workspace_generation ?? '', modelId, beginLocate, configureModel: () => void settings('models'),
    agentThread: snapshot?.agent_thread,
    selectedSkill: snapshot ? draftLinks?.skill : firstSkill,
    selectSkill: skill => snapshot ? editComposerLinks(snapshot.task.id, { skill }) : setFirstSkill(skill),
    practice: draftLinks?.practice,
    practiceTarget: draftLinks?.practiceTarget,
    setPracticeTarget: target => {
      if (!snapshot || !writableTask) return
      editComposerLinks(snapshot.task.id, target ? { practiceTarget: target, clarification: undefined, guidance: undefined } : { practiceTarget: undefined })
      if (target) { selectExercise(undefined); focusComposer() }
    },
    clearPractice: reference => snapshot && editComposerLinks(snapshot.task.id, previous => ({ practice: reference ? previous.practice?.filter(entry => entry !== reference) : undefined })),
    askPractice: async (task, reference) => {
      if (snapshot?.task.id !== task) {
        if (!canLeave()) return
        await select(task, 'answers')
      }
      const current = installedSnapshot.current
      if (selected.current !== task || current?.task.id !== task || current.task_archived || current.task.state !== 'active') return
      selectExercise(undefined)
      editComposerLinks(task, previous => ({ clarification: undefined, guidance: undefined,
        practice: [...(previous.practice ?? []).filter(entry => entry.id !== reference.id || entry.kind !== reference.kind), reference] }))
      focusComposer()
    } }}><NextShell ref={workspace}
    navigation={{ snapshot, tasks, tab, quiz, connected, settingsOpen, continuity: !!models.features?.learning_harness, canLeave, intake,
      openReply: async (task, messageId) => {
        if (!canLeave()) return
        if (snapshot?.task.id !== task) await select(task, 'learning')
        const current = installedSnapshot.current
        if (selected.current !== task || current?.task.id !== task) return
        navigateTab('learning')
        setAgentTarget({ key: `${task}:${current.workspace_generation}:${current.runtime_epoch}`, target: { messageId } })
        workspace.current?.showAgent()
      },
      askNote: async (task, note) => {
        if (!canLeave()) return
        if (snapshot?.task.id !== task) await select(task, 'learning')
        const current = installedSnapshot.current
        if (selected.current !== task || current?.task.id !== task || current.task_archived || current.task.state !== 'active') return
        selectExercise(undefined)
        editComposerLinks(task, previous => ({ clarification: undefined, guidance: undefined,
          notes: [...(previous.notes ?? []).filter(entry => entry.id !== note.id), note] }))
        const passage = note.passage
        if (passage) setMaterialTarget({ task, location: { documentId: passage.document_id, version: passage.version, blockId: passage.block_id, selection: passage.selection } })
        navigateTab('learning'); focusComposer()
      },
      askPlan: async (prompt, task) => {
        if (task) {
          if (!canLeave()) return
          if (snapshot?.task.id !== task) await select(task, 'learning')
          if (selected.current !== task || installedSnapshot.current?.task.id !== task) return
          navigateTab('learning')
        }
        setText([latestComposerText.current, prompt].filter(Boolean).join('\n')); focusComposer()
      },
      openStudy: async (task, ref) => {
        if (!canLeave()) return
        if (snapshot?.task.id !== task) await select(task, 'learning')
        const current = installedSnapshot.current
        if (selected.current !== task || current?.task.id !== task || (snapshot && (current.workspace_generation !== snapshot.workspace_generation || current.runtime_epoch !== snapshot.runtime_epoch))) return
        if (ref?.document_id) setMaterialTarget({ task, location: { documentId: ref.document_id, version: ref.version, blockId: ref.block_id, selection: ref.selection, sectionKey: ref.section_key, questionRevision: ref.question_revision,
          ...(ref.block_id === 'transfer' && ref.question_revision ? { transfer: { document_id: ref.document_id, block_id: ref.block_id, question_revision: ref.question_revision } } : {}) } })
        navigateTab('learning')
      },
      records: () => { setRecordTask(flowKey); setFlowAnswer(null); navigateTab('answers') },
      published: openPublished,
      navigate: view => { setRecordTask(''); setFlowAnswer(null); navigateTab(view) }, create: newTask, settings, select, focusComposer }}
    taskInert={Boolean(snapshot && organization?.archiveTaskId === snapshot.task.id)} agentPending={reviewCount}
    sidebar={active => <>
      <div className="sidebar-heading">
        {filterOpen ? <input ref={filterInput} autoFocus type="search" aria-label={translate('筛选任务')} placeholder={translate('筛选任务') + '…'} value={filter}
          onChange={event => changeTaskFilter(event.target.value)} onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeTaskFilter() }
            if (event.key === 'ArrowDown' || event.key === 'Enter') {
              const first = event.currentTarget.closest('.sidebar-directory')?.querySelector<HTMLButtonElement>('.task-row')
              if (event.key === 'ArrowDown') first?.focus()
              else first?.click()
            }
          }} /> : <b>{translate('我的学习')}</b>}
        <button ref={taskDirectoryButton} className="sidebar-all" aria-expanded={filterOpen} aria-label={filterOpen ? translate('关闭') : translate('筛选任务')} title={filterOpen ? translate('关闭') : translate('筛选任务')} onClick={() => filterOpen ? closeTaskFilter() : setFilterOpen(true)}>{filterOpen ? '×' : <WorkspaceIcon name="search" />}</button>
        <button onClick={newTask} disabled={busy} aria-label={translate('新建任务')} title={translate('新建任务（{0}）', shortcutLabel('N'))}><WorkspaceIcon name="plus" /></button>
      </div>
      {organizationFeedback && <div className="task-list-feedback" role={organizationFeedback.error ? 'alert' : 'status'}>{organizationFeedback.text}{organizationFeedback.error && <button onClick={() => void refreshTasks().then(() => setOrganizationFeedback(null), e => setOrganizationFeedback({ error: true, text: String(e) }))}>{translate("重新查询任务")}</button>}</div>}
      <div className="task-list" role="region" aria-label={translate("未归档任务")} onKeyDown={event => {
        if (!filterOpen || event.altKey || event.metaKey || event.ctrlKey || !(event.target instanceof HTMLButtonElement) || !event.target.matches('.task-row')) return
        if (event.key === 'Escape') { event.stopPropagation(); closeTaskFilter(); return }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.task-row')]
        const next = rows.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1)
        if (next < 0) filterInput.current?.focus()
        else rows[next]?.focus()
      }}>
        {(['pinned', 'recent'] as const).map(group => {
          const items = filteredTasks.filter(task => task.pinned === (group === 'pinned'))
          if (!items.length) return null
          return <div key={group} className="sidebar-group">
            {group === 'pinned' && <div className="sidebar-pinned"><WorkspaceIcon name="pin" />{translate('已置顶')}</div>}
            {items.map(task => {
              const current = active && task.id === snapshot?.task.id
              const progress = task.state === 'active' && task.phase === 'ready' && validProgress(task.progress) ? task.progress : undefined
              const description = progress ? translate('已完成 {0} / {1} 节', progress.completed, progress.total) : directoryStatus(task)
              return <TaskEntry key={task.id} task={task} orderEntry={orderEntry} selected={current} refresh={refresh}
                open={destination => void select(task.id, destination)} organize={(field, button) => void organizeTask(task, field, button)}
                feedback={(text, error = false) => setOrganizationFeedback({ text, error })} row={
                  <button className="task-row" aria-label={task.title} aria-description={description} aria-current={current ? 'page' : undefined} title={`${task.title} · ${description}`} onClick={() => { if (filterOpen) closeTaskFilter(); void select(task.id) }}>
                    {progress ? <ProgressRing value={progress.completed / progress.total} size={18} /> : <WorkspaceIcon name="book" />}
                    <span className="task-name">{task.title}</span>
                    <span className="sidebar-task-meta" aria-hidden="true">
                      {progress ? `${progress.completed}/${progress.total}` : task.state !== 'active' ? directoryStatus(task) : task.phase !== 'ready' && <i data-phase={task.phase} />}
                    </span>
                  </button>
                } />
            })}
          </div>
        })}
        {!filteredTasks.length && <p className="sidebar-empty">{filter.trim() ? translate("没有匹配的任务") : translate("尚无任务")}</p>}
        {taskCursor && <button className="sidebar-load" onClick={() => { taskPageLimit.current += 50; void refreshTasks().catch(error => setError(String(error))) }}>{translate('加载更多任务')}</button>}
      </div>
    </>}
    taskTools={<>{snapshot && <header className="task-heading">
      <div className="task-heading-copy"><h1>{snapshot.task.title}</h1><div className="task-heading-meta"><span className="task-phase" data-phase={snapshot.task_archived ? 'inactive' : reviewCount ? 'review' : currentListTask?.phase ?? (run ? 'running' : 'ready')}>{snapshot.task_archived ? translate("已归档") : reviewCount ? translate("待确认") : taskState(snapshot.task)}</span><TaskTime at={snapshot.records.at(-1)?.created_at ?? currentListTask?.last_activity_at} /></div></div>
      <div className="task-heading-actions"><button disabled={busy || exportOpen} onClick={() => setExportTarget({ key: flowKey })}><WorkspaceIcon name="download" />{translate("导出内容")}</button><details className="task-management"><summary aria-label={translate("任务管理")} title={translate("任务管理")}><WorkspaceIcon name="more" /></summary><div><button disabled={busy || snapshot.task.state === 'stopping'} onClick={() => void act({ type: snapshot.task.state === 'stopped' ? 'task.resume' : 'task.stop', task_id: snapshot.task.id })}>{snapshot.task.state === 'stopped' ? translate("恢复任务") : snapshot.task.state === 'stopping' ? translate("停止中…") : translate("停止任务")}</button><button disabled={busy} onClick={async () => { if (!canLeave() || !confirm(translate("永久删除任务及应用内记录？此操作不能撤销。资源文件先保留并登记收尾，只有全部保护解除后，才能在“存储检查”另行确认物理回收。"))) return; setBusy(true); try { const recovery = await request<{ protected_point: { id: string; task_ids: string[] } | null }>({ type: 'maintenance.status' }); const affected = recovery.protected_point?.task_ids.includes(snapshot.task.id) ? recovery.protected_point.id : undefined; if (affected && !confirm(translate("该任务仍受当前恢复点保护。继续删除将废止整个恢复点，其他任务也无法再从此点恢复。确认继续？"))) return; await request({ type: 'task.delete', task_id: snapshot.task.id, ...(affected ? { invalidate_recovery_id: affected } : {}) }); composerDrafts.current.delete(draftKey(snapshot)); setOrganizationFeedback({ error: false, text: affected ? translate("任务已删除，原恢复点已废止。资源文件保留。") : translate("任务已删除。资源文件保留。") }); selected.current = null; generation.current++; resetViewPage(0); installSnapshot(null); setTaskQueue(null); setText(''); setError(''); await refresh() } catch (e) { setError(String(e)) } finally { setBusy(false) } }}>{translate("删除")}</button></div></details></div></header>}
    <div className="workspace-tabs" role="tablist" aria-label={translate("任务工作区")} aria-orientation="vertical">{([
      ['learning', translate("学习"), 'chat'], ['surface', translate("内容"), 'doc'], ['resources', translate("材料"), 'folder'], ['execution', translate("记录"), 'clock']
    ] as const).map(([id, label, glyph]) => <button key={id} role="tab" id={`tab-${id}`} aria-selected={id === 'execution' ? ['execution', 'data', 'answers'].includes(tab) : id === 'surface' ? ['surface','published-version'].includes(tab) : tab === id} aria-controls={id === 'learning' ? 'learning-panel' : 'workspace-panel'} onClick={() => { if (id === 'surface') openPublished(); else if (canLeave()) { setError(''); setFlowContent(null); navigateTab(id) } }}><WorkspaceIcon name={glyph} />{label}</button>)}</div></>}
    content={<>{snapshot && intake}
    {detachedDrafts.length > 0 && <section className="notice" aria-label={translate("恢复前未发送文本")}><h3>{translate("恢复前未发送文本（只读，未自动发送）")}</h3>{detachedDrafts.map((draft, index) => <pre key={index}>{draft}</pre>)}<button onClick={() => { if (confirm(translate("确认清除当前窗口保留的恢复前未发送文本？"))) setDetachedDrafts([]) }}>{translate("清除恢复前文本")}</button></section>}
    {maintenanceUnknown && <div className="error" role="alert">{translate("维护结果尚未确认，输入保持暂停。")}<button onClick={() => void queryMaintenance().catch(e => setError(String(e)))}>{translate("查询原维护结果")}</button></div>}
    {surfaceUnknown && <div className="error" role="alert">{translate("替换结果尚未确认，目标输入保持暂停。只查询原动作，不重发。")}<button disabled={busy} onClick={() => void querySurfaceOutcome()}>{translate("查询原替换结果并同步")}</button></div>}
    {error && <div className="error" role="alert">{error}<button onClick={() => void Promise.all([refresh(), reloadModels()]).catch(e => setError(String(e)))}>{translate("重新查询状态")}</button></div>}
    {snapshot && <ManagedFormRecovery key={flowKey} snapshot={snapshot} disabled={busy || !!maintenance.current} refresh={refresh} />}
    {snapshot ? <>
    <LearningMaterialWorkspace key={flowKey} quiz={quiz} onNavigate={invalidateNavigation} onMaterial={onReadingMaterial} taskId={snapshot.task.id} cursor={snapshot.harness?.cursor} active={tab === 'learning'} writable={writableTask} modelId={modelId} onDelete={documentId => {
      const task = snapshot.task.id
      setMaterialTarget(previous => previous?.task === task && previous.location.documentId === documentId ? undefined : previous)
      selectExercise(previous => previous?.task === task && previous.item.question.document_id === documentId ? undefined : previous)
      editComposerLinks(task, previous => ({ material: previous.material?.filter(entry => entry.focus.document_id !== documentId),
        practice: previous.practice?.filter(entry => entry.document_id !== documentId) }))
    }} onAnswer={item => { selectExercise({ task: snapshot.task.id, item }); workspace.current?.showAgent() }} onAsk={(focus, label, prompt, quote) => {
      if (!writableTask) return
      selectExercise(undefined)
      editComposerLinks(snapshot.task.id, previous => {
        const existing = focus.selection ? previous.material?.filter(item => item.focus.selection) ?? [] : []
        const key = JSON.stringify([focus.document_id, focus.version, focus.selection ?? focus.block_id])
        const material = existing.some(item => item.key === key) ? existing : [...existing, { key, focus, label, quote }]
        return { clarification: undefined, guidance: undefined, material }
      })
      if (prompt) setText([latestComposerText.current, prompt].filter(Boolean).join('\n'))
      focusComposer()
    }} target={materialTarget?.task === snapshot.task.id ? materialTarget.location : undefined} locateRequest={locateFeedbackRequest} onExportFeedback={openFeedbackExport}
      empty={<section className="shell-empty"><WorkspaceIcon name="book" /><h2>{translate("还没有讲义")}</h2>
        {snapshot.task_archived || snapshot.task.state !== 'active' ? <p>{translate("恢复任务后可以继续学习。")}</p> : <>
          <p>{translate("导入教材或笔记，或告诉学习 Agent 你想学什么。生成的讲义会显示在这里。")}</p>
          <button className="primary" onClick={() => { if (canLeave()) navigateTab('resources') }}>{translate("查看资料")}</button>
          <button onClick={modelId ? focusComposer : () => void settings('models')}>{modelId ? translate("问 Agent") : translate("配置模型")}</button>
        </>}
      </section>} />
    <div className="workspace-scroll" role="tabpanel" id="workspace-panel" hidden={tab === 'learning' || quiz} aria-labelledby={`tab-${tab === 'answers' || tab === 'data' ? 'execution' : tab === 'published-version' ? 'surface' : tab}`}>
      {['execution', 'data', 'answers'].includes(tab) && <nav className="workspace-record-nav" aria-label={translate("记录分类")}>{([
        ['execution', translate("执行记录")], ['data', translate("任务数据")], ['answers', translate("作答记录")]
      ] as const).map(([id, label]) => <button key={id} aria-pressed={tab === id} onClick={() => { if (canLeave()) { setRecordTask(flowKey); setFlowAnswer(null); navigateTab(id) } }}>{label}</button>)}</nav>}
      {tab === 'surface' && <div className="document">
        {activeFlowPractice && <div className="notice" role="region" aria-label={translate("精确练习")}>
          <p>{snapshot.views.some(view => view.id === activeFlowPractice.view_id && view.revision === activeFlowPractice.revision)
            ? translate("这次交卷将提交给原练习。") : translate("原练习的题面已变更或不在当前页。")}</p>
          <button type="button" onClick={() => { navigation.current++; setFlowPractice(null) }}>{translate("退出原练习")}</button>
        </div>}
        {snapshot.views.length > 1 && handouts.length !== snapshot.views.length && <nav className="content-directory" aria-label={translate("内容目录")}>
          <label htmlFor="content-location">{translate("本页内容")}</label>
          <select id="content-location" value="" onChange={event => document.getElementById(`content-${event.target.value}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' })}>
            <option value="" disabled>{translate("定位到内容…")}</option>
            {snapshot.views.map((view, index) => <option key={view.id} value={view.id}>{viewTitle(view, index)}</option>)}
          </select>
        </nav>}
        {snapshot.view_page && snapshot.view_page.total > 10 && <div className="inline-actions"><button disabled={busy || snapshot.view_page.offset === 0} onClick={() => void changeViewPage(snapshot.view_page!.offset - 10)}>{translate("上一页内容")}</button><span>{translate("第")} {snapshot.view_page.offset + 1}–{Math.min(snapshot.view_page.offset + 10, snapshot.view_page.total)} {translate("项 / 共")} {snapshot.view_page.total} {translate("项")}</span><button disabled={busy || snapshot.view_page.offset + 10 >= snapshot.view_page.total} onClick={() => void changeViewPage(snapshot.view_page!.offset + 10)}>{translate("下一页内容")}</button></div>}
        <HandoutDirectory handouts={handouts} />
        {(snapshot.surface.layout?.slots.flatMap(slot => slot.groups) ?? [{ id: 'default', type: 'column', views: snapshot.views.map(v => v.id) }]).map(group => <div key={group.id} className={'surface-group ' + (group.type === 'responsive_columns' ? 'surface-columns' : '')} style={{ ...(group.type === 'responsive_columns' && 'column_weights' in group && group.column_weights ? { '--surface-columns': group.column_weights.map(weight => `minmax(0,${weight}fr)`).join(' ') } : {}), gap: ({ none: 0, small: 8, medium: 16, large: 24 } as Record<string, number>)[group.gap ?? 'medium'], alignItems: group.align === 'start' ? 'start' : group.align === 'center' ? 'center' : 'stretch' }}>
          {group.views.map(viewId => {
            const view = snapshot.views.find(item => item.id === viewId)
            if (!view) return null
            return <ManagedView key={`${flowKey}:${view.id}`} practice={activeFlowPractice?.view_id === view.id ? activeFlowPractice : undefined} onPracticeAccepted={intent => {
              setFlowPractice(old => old?.key === flowKey && 'intent_key' in old.target && old.target.intent_key === intent ? null : old)
            }} view={view} taskId={snapshot.task.id} onGuide={models.features?.learning_harness ? form_id => selectGuidance(snapshot.task.id, {kind:'new',mode:'hint',question:{view_id:view.id,revision:view.revision,form_id}}) : undefined} viewOffset={snapshot.view_page?.offset ?? 0} enabled={!busy && snapshot.task.state === 'active'} refresh={refresh} onDirty={onDirty} onSubmission={onSubmission} register={registerEditor} />
          })}
        </div>)}
        {!snapshot.views.length && <section className="empty-state"><h2>{translate("尚无已发布内容")}</h2><p>{translate("讲义和正式练习发布后会显示在这里。")}</p><button type="button" onClick={() => openLearning()}>{translate("返回学习")}</button></section>}
      </div>}
      {tab === 'resources' && (resumedSource ? <section className="inspector task-reading materials-page" id="resumed-source" tabIndex={-1} aria-label={translate("续学原文")}>
        <header className="task-page-heading"><h2>{resumedSource.label}</h2><button onClick={() => navigateTab('resources')}>{translate("返回材料列表")}</button></header>
        <CitationContent source={resumedSource}/>
        {resumedSource.original_pdf && <MaterialBinaryPreview key={`${resumedSource.original_pdf.resource_id}:${resumedSource.original_pdf.page}`} taskId={snapshot.task.id}
          resourceId={resumedSource.original_pdf.resource_id} expectedVersion={resumedSource.original_pdf.version} name={resumedSource.label} mime="application/pdf"
          byteLength={resumedSource.original_pdf.byte_length} initialPage={resumedSource.original_pdf.page} />}
      </section> : <Materials key={flowKey} taskId={snapshot.task.id} active={writableTask} onDirty={onDirty} materialWrites={materialWrites} onGuide={models.features?.learning_harness ? source => selectGuidance(snapshot.task.id, {kind:'new',mode:'explain',source}) : undefined}
        onAsk={prompt => {
          selectExercise(undefined)
          if (!prompt) {
            editComposerLinks(snapshot.task.id, { clarification: undefined })
            focusComposer(); return true
          }
          editComposerLinks(snapshot.task.id, { guidance: undefined, clarification: undefined, material: undefined, message: undefined })
          setText([latestComposerText.current, prompt].filter(Boolean).join('\n')); focusComposer(); return true
        }} />)}
      {tab === 'data' && <TaskData key={snapshot.task.id} snapshot={snapshot} />}
      {tab === 'answers' && !quiz && <AnswerHistory key={flowKey} snapshot={snapshot} modelId={modelId} initialId={flowAnswer?.key === flowKey ? flowAnswer.answerId : undefined} feedbackId={flowAnswer?.key === flowKey ? flowAnswer.feedbackId : undefined} locateRequest={locateFeedbackRequest} onExportFeedback={openFeedbackExport}
        onCloseTarget={() => setFlowAnswer(null)} continueDisabled={busy || !modelId || !writableTask}
        onReturnToContent={openPublished} onAccepted={() => { void refresh().catch(() => {}) }} />}
      {tab === 'published-version' && (flowContent?.task_id === snapshot.task.id && flowContent.runtime_epoch === snapshot.runtime_epoch ? <PublishedFlowVersion value={flowContent} onClose={openPublished} /> : <div className="published-version"><p role="status">{translate("该版本在当前工作区不可用。")}</p><button type="button" onClick={openPublished}>{translate("回到当前内容")}</button></div>)}
      {flowRecord?.key === flowKey && <AgentDialog title={flowRecord.action.kind === 'approval' ? translate("待审批操作") : translate("原操作结果")} close={() => { if (!flowRecordPending) setFlowRecord(null) }}>
        {flowRecord.action.kind === 'action' || flowRecord.action.kind === 'call' ? <RecordBrowser taskId={snapshot.task.id} kind={flowRecord.action.kind} label={translate("原操作")} initialId={flowRecord.action.id} followReferences={false} />
          : flowRecord.approval ? <ApprovalCard id={flowRecord.action.id} label={approvalLabel({ summary: flowRecord.approval })} busy={flowRecordPending} proceed={translate("批准")} reject={translate("拒绝")} onProceed={() => void checkFlowRecord('approve')} onReject={() => void checkFlowRecord('deny')} />
          : flowRecord.operation && <><p>{translate("操作编号：")}{flowRecord.operation.id}</p><p role="status">{({ committed: translate("已确认提交"), not_applied: translate("未生效"), cancelled: translate("已取消") } as Record<string, string>)[flowRecord.operation.state] ?? translate("原操作结果待核对。")}</p><button type="button" disabled={flowRecordPending} onClick={() => void checkFlowRecord()}>{translate("重新核对原操作")}</button></>}
        {flowRecordStatus && <p role="status">{flowRecordStatus}</p>}
      </AgentDialog>}
      {tab === 'execution' && <ExecutionHistory key={snapshot.task.id} snapshot={snapshot} />}
    </div></> : null}</>}
    agent={<><AgentPanel onOpenMaterial={openMaterial} onOpenPage={page => void openLearningPage(page)} onReplyToQuestion={snapshot ? id => { selectExercise(undefined); editComposerLinks(snapshot.task.id, { material: undefined, clarification: id }); focusComposer() } : undefined} key={flowKey || 'no-task'} snapshot={snapshot} run={run} locate={agentTarget?.key === flowKey ? agentTarget.target : undefined} queue={taskQueue} onRequestAction={openRequestAction} busy={busy} onOpenContent={openPublished} act={act} onConfirmSurface={update => void completeSurface(update, true)} modelId={modelId} learning={snapshot && models.features?.learning_harness ? {
      continueWith: object_id => { selectExercise(undefined); editComposerLinks(snapshot.task.id, { clarification: undefined, material: undefined, guidance: { kind: 'continue', object_id } }); focusComposer() },
    } : undefined} />{snapshot ? requestComposer : <div className="learning-input agent-learning-input">
      <form className="composer learning-composer-form" onSubmit={event => { event.preventDefault(); newTask() }}>
        <div className="composer-input" onClick={event => { if (event.target === event.currentTarget) composer.current?.focus() }}>
          <StudyPrompts text={firstQuestion} starter disabled={busy} change={value => { setFirstQuestion(value); composer.current?.focus() }} />
          <AgentInput ref={composer} rows={1} aria-label={translate('新任务草稿')} placeholder={translate('写下问题，创建任务后再发送')} disabled={busy} value={firstQuestion} change={setFirstQuestion} onCommandChange={setDraftCommandOpen} onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            event.preventDefault()
            if (firstQuestion.trim() && !isAgentCommand(firstQuestion) && !event.repeat) newTask()
          }} />
          <div className="composer-input-actions">{modelControls}<button disabled={busy || draftCommandOpen || isAgentCommand(firstQuestion)} className="primary" aria-label={translate('为草稿创建任务')} title={translate('为草稿创建任务')}>↑</button></div>
        </div>
      </form>
    </div>}</>}
    footer={<><span className={connected ? 'online' : ''}>{connected ? translate("● 运行时已连接") : translate("○ 未连接运行时")}</span><span>{translate("本地运行")}</span><span>{snapshot ? translate("{0} 个内容单元 · {1} 个数据对象 · {2} 份作答", snapshot.views.length, snapshot.task_data.total, snapshot.answer_total) : translate("{0} 个本地任务", tasks.length)}</span></>}
  >
    {exportOpen && snapshot && <DialogFocus><ExportPanel key={flowKey} snapshot={snapshot} initialFeedback={exportTarget?.initialFeedback} close={() => setExportTarget(undefined)} /></DialogFocus>}
    {settingsOpen && <ApplicationSettings page={settingsPage} setPage={setSettingsPage} close={() => { if (!settingsBusy && !maintenance.current) setSettingsOpen(false) }} locked={settingsBusy || busy || Boolean(maintenance.current)} textSize={textSize} setTextSize={setTextSize} models={models} reloadModels={reloadModels} modelId={modelId} setModelId={setModelId} onBusy={setSettingsBusy}
      plugins={<PluginSettings key={snapshot?.task.id ?? 'no-task'} task={snapshot?.task.id ?? ''} changed={refresh} onBusy={setSettingsBusy} taskSelection={<>
        <select aria-label={translate("插件管理任务")} value={snapshot?.task.id ?? ''} disabled={!tasks.length || busy} onChange={event => { if (event.target.value) void select(event.target.value) }}>
          <option disabled value="">{tasks.length ? translate("选择一个任务") : translate("暂无任务")}</option>
          {tasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select>
        {!snapshot && <button disabled={busy} onClick={newTask}>{translate("新建任务")}</button>}
      </>} />}
      data={<DataSettings archive={workspaceArchive} busy={setSettingsBusy} refresh={refresh} refreshRestored={refreshRestoredWorkspace} maintenance={()=>setSettingsPage('storage')}/>}
      archive={<ArchiveSettings locked={settingsBusy || busy || Boolean(maintenance.current)} onBusy={setSettingsBusy} onRestored={() => { setOrganizationFeedback(null); void refreshTasks().catch(error => setError(String(error))) }} />}
      storage={<StorageStatus embedded onBusy={setSettingsBusy} createRecovery={createRecovery} restoreRecovery={restoreRecovery} collectStaging={collectStaging} retireReplica={retireReplica} collectResource={collectResource} close={() => { if (!maintenance.current) setSettingsOpen(false) }} />}
    />}
    {creating && <DialogFocus><div className="overlay" onClick={e => { if (e.target === e.currentTarget && !busy) setCreating(false) }}><form className="modal" role="dialog" aria-modal="true" aria-label={translate("新建任务")} onKeyDown={e => {
      if (taskNameComposing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
        if (e.key === 'Enter') e.preventDefault()
        return
      }
      if (e.key === 'Escape' && !busy) setCreating(false)
    }} onSubmit={async event => {
      event.preventDefault()
      if (taskNameComposing.current || busy || !title.trim()) return
      setCreationError(''); setBusy(true)
      try {
        const next = await request<Snapshot>({ type: 'task.create', title })
        if (!snapshot && firstQuestion.trim()) {
          composerDrafts.current.set(draftKey(next), firstQuestion)
          if (firstSkill) setComposerLinks(current => new Map(current).set(draftKey(next), { skill: firstSkill }))
          setFirstSkill(undefined)
          setFirstQuestion('')
        }
        changeSelection(next.task.id); installSnapshot(next); setCreating(false); setTitle(''); await refresh(); focusComposer()
      } catch (error) { setCreationError(String(error)) } finally { setBusy(false) }
    }}><h2>{translate("新建任务")}</h2>{creationError && <p className="error" role="alert">{creationError}</p>}<label htmlFor="title">{translate("任务名称")}</label><input autoFocus id="title" maxLength={200} required value={title} onChange={e => setTitle(e.target.value)} onCompositionStart={() => { taskNameComposing.current = true }} onCompositionEnd={e => { taskNameComposing.current = false; setTitle(e.currentTarget.value) }} placeholder={translate("为这个任务命名")} /><p className="muted">{translate("创建后可以输入想学的内容，或导入资料。")}</p><div><button type="button" disabled={busy} onClick={() => setCreating(false)}>{translate("取消")}</button><button className="primary" disabled={busy || !title.trim()}>{translate("创建任务")}</button></div></form></div></DialogFocus>}
  </NextShell></SubmissionWorkspace.Provider></MessageComposer.Provider>
}
const stopScrollbars = autoHideScrollbars(document)
import.meta.hot?.dispose(stopScrollbars)
createRoot(document.getElementById('root')!).render(<App />)
