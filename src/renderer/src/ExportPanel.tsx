import { translate, language } from './i18n'
import { InlineMarkup } from './InlineMarkup'
import { useEffect, useRef, useState } from 'react'
import { hostRequest } from './ModelSettings'
import type { ExportFeedbackPage, ExportFeedbackReference, ExportFeedbackVersion, ExportSelection, Snapshot } from '../../shared/types'
import type { LearningFragmentRef, LearningMaterial, LearningMaterialPage } from '../../shared/learning-presentation'
type CatalogFragment = { id: string; category: string; selectable: boolean; personal_binding?: { answer_id: string; view_history_id: string } }
const sourceChanged = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'EXPORT_SOURCE_CHANGED'
function FeedbackVersions({ task_id, answer_id, selected, pinned, disabled, choose }: {
  task_id: string; answer_id: string; selected?: string; pinned?: ExportFeedbackVersion; disabled: boolean; choose(value?: string): void
}) {
  const [items, setItems] = useState<ExportFeedbackVersion[]>([]), [before, setBefore] = useState<number | null>(null)
  const [pending, setPending] = useState(true), [unavailable, setUnavailable] = useState(false)
  const serial = useRef(0)
  async function load(cursor?: number) {
    const turn = ++serial.current
    setPending(true); setUnavailable(false)
    try {
      const page = await hostRequest<ExportFeedbackPage>({ type: 'export.feedback', task_id, answer_id, ...(cursor === undefined ? {} : { before: cursor }) })
      if (serial.current !== turn) return
      setItems(old => cursor === undefined ? page.items : [...old, ...page.items.filter(item => !old.some(previous => previous.feedback_id === item.feedback_id))])
      setBefore(page.next_before)
    } catch { if (serial.current === turn) setUnavailable(true) }
    finally { if (serial.current === turn) setPending(false) }
  }
  useEffect(() => { void load(); return () => { serial.current++ } }, [task_id, answer_id])
  const visible = pinned && !items.some(item => item.feedback_id === pinned.feedback_id) ? [...items, pinned] : items
  return <fieldset className="export-feedback-versions">
    <legend>{translate("反馈版本 ·")} {answer_id.slice(0, 8)}</legend>
    <label><input type="radio" name={`export-feedback-${answer_id}`} checked={!selected} disabled={disabled} onChange={() => choose()} />{translate("不附反馈")}</label>
    {selected && !visible.some(item => item.feedback_id === selected) && <p>{translate("已选反馈 ·")} {selected.slice(0, 8)}</p>}
    {visible.map(item => <label key={item.feedback_id}>
      <input type="radio" name={`export-feedback-${answer_id}`} checked={selected === item.feedback_id} disabled={disabled} onChange={() => choose(item.feedback_id)} />
      <InlineMarkup text={item.excerpt || translate("已确认反馈")} /> · {new Date(item.created_at).toLocaleString(language())} · {item.feedback_id.slice(0, 8)}
    </label>)}
    {pending && <p role="status">{translate("正在读取反馈版本…")}</p>}
    {unavailable && <p role="status">{translate("暂时无法读取反馈版本。已选引用保持不变。")}</p>}
    {!pending && !unavailable && !visible.length && <p>{translate("没有可选的已确认反馈。")}</p>}
    <button disabled={disabled || pending} onClick={() => void load()}>{translate("刷新反馈版本")}</button>
    {before !== null && <button disabled={disabled || pending} onClick={() => void load(before)}>{translate("加载更早反馈")}</button>}
  </fieldset>
}

export function ExportPanel({ snapshot, initialFeedback, close }: { snapshot: Snapshot; initialFeedback?: ExportFeedbackReference; close(): void }) {
  const [job, setJob] = useState<any>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [answers, setAnswers] = useState<string[]>(initialFeedback ? [initialFeedback.answer_id] : []), [history, setHistory] = useState<any[]>([])
  const [check, setCheck] = useState<any>(null)
  const [loadedPreview, setLoadedPreview] = useState<string>()
  const [feedback, setFeedback] = useState<Record<string, string>>(initialFeedback ? { [initialFeedback.answer_id]: initialFeedback.feedback_id } : {})
  const [pinned, setPinned] = useState<ExportFeedbackVersion>()
  const [initialValidity, setInitialValidity] = useState<'pending' | 'valid' | 'invalid'>(initialFeedback ? 'pending' : 'valid')
  const [inspection, setInspection] = useState<any>(null)
  const checkEpoch = useRef(0), checkId = useRef<string | null>(null)
  const [views, setViews] = useState(snapshot.views.map(view => view.id))
  const [materials, setMaterials] = useState<LearningMaterial[]>([]), [materialSelection, setMaterialSelection] = useState<LearningFragmentRef[]>([])
  const [materialPage, setMaterialPage] = useState<LearningMaterialPage | null>(null)
  const [catalog, setCatalog] = useState<{ items: {id:string;revision:number;history_id:string;fragments:CatalogFragment[]}[]; offset:number; total:number } | null>(null)
  const [fragments, setFragments] = useState<Record<string, string[]>>({})
  const [answerItems, setAnswerItems] = useState<{ id:string;created_at:string }[]>([]), [answerCursor, setAnswerCursor] = useState<string | null>(null)
  const alive = useRef(true), queryEpoch = useRef(0)
  const partial = Boolean(job?.issues?.length)
  const [sourceRevision] = useState(snapshot.surface.revision)
  const task_id = snapshot.task.id
  const count = views.length + materialSelection.length
  const selection: ExportSelection = { task_id, answer_ids: answers, feedback_ids: answers.flatMap(id => feedback[id] ? [feedback[id]] : []),
    ...(views.length ? { view_ids: views, expected_revision: sourceRevision, fragment_selection: views.map(view_id => ({ view_id, fragment_ids: fragments[view_id] ?? [] })) } : {}),
    ...(materialSelection.length ? { material_selection: materialSelection } : {}) }
  const initialSelected = initialFeedback && feedback[initialFeedback.answer_id] === initialFeedback.feedback_id
  const canPrepare = !busy && count > 0 && (!views.length || !!catalog) && (!initialSelected || initialValidity === 'valid')
  const visibleAnswers = initialFeedback && !answerItems.some(item => item.id === initialFeedback.answer_id)
    ? [{ id: initialFeedback.answer_id, created_at: '' }, ...answerItems] : answerItems
  useEffect(() => {
    if (!initialFeedback) return
    let active = true
    void hostRequest<ExportFeedbackPage>({ type: 'export.feedback', task_id, ...initialFeedback }).then(page => {
      if (!active) return
      const hit = page.items.find(item => item.feedback_id === initialFeedback.feedback_id)
      setPinned(hit); setInitialValidity(hit ? 'valid' : 'invalid')
    }).catch(() => { if (active) setInitialValidity('invalid') })
    return () => { active = false }
  }, [task_id, initialFeedback])
  function chooseFeedback(answer: string, version?: string) {
    setFeedback(old => {
      const next = { ...old }
      if (version) next[answer] = version
      else delete next[answer]
      return next
    })
  }
  const selectionKey = JSON.stringify(selection)
  const visibleCheck = check?.key === selectionKey ? check : null
  async function cancelInspection() {
    const id = checkId.current
    if (!id) return
    const result = await hostRequest<any>({ type: 'export.check.cancel', task_id, check_id: id })
    if (alive.current && checkId.current === id) setInspection(result)
  }
  async function inspectSelection(offset = 0) {
    const epoch = checkEpoch.current, key = selectionKey
    if (offset) {
      const result = await hostRequest<any>({ type: 'export.check.status', task_id, check_id: checkId.current!, offset })
      if (!alive.current || epoch !== checkEpoch.current) return
      if (result.phase !== 'ready' || check?.selection_hash !== result.selection_hash) { setCheck(null); throw Error(translate("导出来源已变化，请重新检查选择")) }
      setCheck({ ...result, key, issues: [...check.issues, ...result.issues] }); return
    }
    setError(''); setCheck(null); setInspection({ phase: 'starting', exited: false })
    try {
      const result = await hostRequest<any>({ type: 'export.check.start', ...selection })
      if (!alive.current || epoch !== checkEpoch.current) {
        await hostRequest({ type: 'export.check.cancel', task_id, check_id: result.id }); return
      }
      checkId.current = result.id; setInspection(result)
    } catch (e) { if (alive.current && epoch === checkEpoch.current) { setInspection(null); setError(String(e)) } }
  }
  useEffect(() => {
    checkEpoch.current++; setCheck(null)
    const id = checkId.current
    checkId.current = null; setInspection(null)
    if (id) void hostRequest({ type: 'export.check.cancel', task_id, check_id: id }).catch(() => {})
    return () => {
      checkEpoch.current++
      const previous = checkId.current
      checkId.current = null
      if (previous) void hostRequest({ type: 'export.check.cancel', task_id, check_id: previous }).catch(() => {})
    }
  }, [selectionKey])
  useEffect(() => {
    if (!inspection?.id || !['checking', 'cancelling'].includes(inspection.phase)) return
    const id = inspection.id, epoch = checkEpoch.current
    let active = true, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const result = await hostRequest<any>({ type: 'export.check.status', task_id, check_id: id, offset: 0 })
        if (!active || !alive.current || epoch !== checkEpoch.current) return
        setInspection(result)
        if (result.phase === 'ready') setCheck({ ...result, key: selectionKey })
        else if (['failed', 'invalidated'].includes(result.phase)) { setCheck(null); setError(result.error) }
        if (['checking', 'cancelling'].includes(result.phase)) timer = setTimeout(poll, 100)
      } catch (e) { if (active && alive.current) { setInspection(null); setCheck(null); setError(String(e)) } }
    }
    timer = setTimeout(poll, 50)
    return () => { active = false; clearTimeout(timer) }
  }, [inspection?.id, inspection?.phase, selectionKey])
  const reload = async () => setHistory(await hostRequest<any[]>({ type: 'export.list', task_id }))
  async function loadCatalog(offset = 0) { const page = await hostRequest<NonNullable<typeof catalog>>({ type: 'export.catalog', task_id, offset, expected_revision: sourceRevision }); setCatalog(page); setFragments(old => { const next = { ...old }; for (const view of page.items) if (!next[view.id]) next[view.id] = view.fragments.filter(f => f.category === 'learning').map(f => f.id); return next }) }
  async function loadMaterials(before?: number) {
    const page = await hostRequest<LearningMaterialPage>({ type: 'host.learning.materials', task_id, ...(before === undefined ? {} : { before }) })
    if (!alive.current) return
    setMaterialPage(page)
    setMaterials(old => before === undefined ? page.materials : [...old, ...page.materials.filter(material => !old.some(item => item.document_id === material.document_id))])
    if (before === undefined) setMaterialSelection(page.materials.slice(0, 50 - views.length).map(({ document_id, version }) => ({ document_id, version })))
  }
  async function loadAnswers(more = false) {
    const page = await hostRequest<any>({ type: 'export.answers', task_id, ...(more && answerCursor ? { cursor: answerCursor } : {}) })
    setAnswerItems(old => more ? [...old, ...page.items.filter((item: { id: string }) => !old.some(entry => entry.id === item.id))] : page.items); setAnswerCursor(page.next_cursor)
  }
  useEffect(() => { alive.current = true; void Promise.all([reload(), loadCatalog(), loadAnswers(), loadMaterials()]).catch(e => setError(String(e))); return () => { alive.current = false } }, [task_id])
  async function status(id: string) {
    const epoch = queryEpoch.current
    const next = await hostRequest<any>({ type: 'export.status', task_id, operation_id: id })
    const result = next.phase === 'preview' ? await hostRequest<any>({ type: 'export.preview', task_id, operation_id: id }) : next
    if (alive.current && epoch === queryEpoch.current) setJob(result)
  }
  function previewError(error: unknown, id?: string) {
    queryEpoch.current++
    setJob((old: any) => old && (!id || old.id === id) ? { ...old, html: undefined, sourceInvalid: old.sourceInvalid || sourceChanged(error) } : old)
    setLoadedPreview(undefined)
    setError(String(error))
  }
  useEffect(() => {
    const { id, phase, html } = job ?? {}
    if (!(phase === 'preparing' && !busy) && !(phase === 'preview' && html)) return
    let active = true, timer: ReturnType<typeof setTimeout>
    const epoch = queryEpoch.current, current = () => active && alive.current && epoch === queryEpoch.current
    const poll = async () => {
      if (!current()) return
      try {
        if (phase === 'preparing') {
          await status(id)
          if (current()) setError('')
        }
        else {
          const next = await hostRequest<any>({ type: 'export.status', task_id, operation_id: id })
          if (current() && next.phase !== 'preview') { setLoadedPreview(undefined); setJob(next) }
        }
      } catch (error) {
        if (!current()) return
        if (phase === 'preview' || sourceChanged(error)) { previewError(error, id); return }
        setError(String(error))
      }
      if (current()) timer = setTimeout(poll, phase === 'preparing' ? 500 : 1000)
    }
    timer = setTimeout(poll, phase === 'preparing' ? 100 : 1000)
    return () => { active = false; clearTimeout(timer) }
  }, [task_id, job?.id, job?.phase, Boolean(job?.html), busy])
  async function act(work: () => Promise<void>) {
    queryEpoch.current++; setBusy(true); setError('')
    try { await work(); await reload() }
    catch (e) {
      if (sourceChanged(e)) previewError(e)
      else setError(String(e))
    } finally { queryEpoch.current++; setBusy(false) }
  }
  async function dismiss() {
    close()
  }
  return <div className="overlay"><section className="modal export-panel" role="dialog" aria-modal="true" aria-label={translate("导出离线材料")}><h2>{translate("导出离线材料")}</h2>
    <p>{translate("固定已发布内容版本，不调用模型或插件。默认排除个人作答、反馈和未提交草稿；正文和图片仍可能包含个人信息，请检查预览。")}</p>
    {error && <p role="alert" className="error">{error}</p>}
    {initialSelected && initialValidity === 'invalid' && <p role="alert">{translate("原反馈已不可用或无法核对。请重新选择反馈。")}</p>}
    {!job && <><fieldset><legend>{translate("已发布内容（最多 50 项，已选")} {count} {translate("项）")}</legend>
      {materials.map(({ document_id, version, title }) => {
        const checked = materialSelection.some(item => item.document_id === document_id)
        return <div key={document_id}><label><input type="checkbox" checked={checked} disabled={busy || (!checked && count >= 50)} onChange={event => {
          const selected = event.target.checked
          setMaterialSelection(old => selected ? [...old, { document_id, version }] : old.filter(item => item.document_id !== document_id))
        }} />{title}</label></div>
      })}
      {materialPage?.next_before != null && <button disabled={busy} onClick={() => void act(() => loadMaterials(materialPage.next_before!))}>{translate("加载更多学习材料")}</button>}
      {materialPage && !materials.length && catalog?.total === 0 && materialPage.next_before === null && <p>{translate("暂无可导出的已发布内容。")}</p>}
      {catalog?.items.map((view, index) => <div key={view.id}><label><input type="checkbox" checked={views.includes(view.id)} disabled={busy || (!views.includes(view.id) && count >= 50)} onChange={event => setViews(old => event.target.checked ? [...old, view.id] : old.filter(id => id !== view.id))} />{translate("内容")} {catalog.offset + index + 1} {translate("· 版本")} {view.revision}</label>{views.includes(view.id) && view.fragments.map(f => <label key={f.id}><input type="checkbox" checked={(fragments[view.id] ?? []).includes(f.id)} disabled={busy || !f.selectable} onChange={e => setFragments(old => ({ ...old, [view.id]: e.target.checked ? [...(old[view.id] ?? []), f.id] : (old[view.id] ?? []).filter(id => id !== f.id) }))} />{translate("片段")} {f.id} · {f.category}{f.personal_binding ? translate(" · 需另选正式作答 {0}（附原题）", f.personal_binding.answer_id.slice(0, 8)) : f.category !== 'learning' ? translate(" · 缺少绑定或分类，不可选择") : ''}</label>)}</div>)}{!!catalog?.total && <><p>{translate("共")} {catalog.total} {translate("项，翻页保留选择；内容版本变化时请关闭后重新选择。")}</p><button disabled={busy || catalog.offset === 0} onClick={() => void act(() => loadCatalog(Math.max(0, catalog.offset - 20)))}>{translate("上一页导出内容")}</button><button disabled={busy || catalog.offset + catalog.items.length >= catalog.total} onClick={() => void act(() => loadCatalog(catalog.offset + 20))}>{translate("下一页导出内容")}</button></>}</fieldset><details open={initialFeedback ? true : undefined}><summary>{translate("可选：附带已提交作答（已选")} {answers.length} {translate("份）")}</summary>{visibleAnswers.map(a => <div key={a.id}>
      <label><input type="checkbox" checked={answers.includes(a.id)} disabled={busy || (!answers.includes(a.id) && answers.length >= 50)} onChange={e => {
        const checked = e.target.checked
        setAnswers(old => checked ? [...old, a.id] : old.filter(x => x !== a.id))
        if (!checked) chooseFeedback(a.id)
      }} />{a.created_at ? new Date(a.created_at).toLocaleString(language()) : translate("原作答")} · {a.id.slice(0, 8)} {translate("· 原题版本绑定")}</label>
      {answers.includes(a.id) && <FeedbackVersions task_id={task_id} answer_id={a.id} selected={feedback[a.id]}
        pinned={a.id === initialFeedback?.answer_id ? pinned : undefined} disabled={busy} choose={version => chooseFeedback(a.id, version)} />}
    </div>)}{answerCursor && <button disabled={busy} onClick={() => void act(() => loadAnswers(true))}>{translate("加载更多可选作答")}</button>}</details><button disabled={!canPrepare || inspection?.exited === false} onClick={() => void inspectSelection()}>{translate("检查当前导出选择")}</button>{inspection && <section aria-label={translate("后台预检状态")}><p role="status">{translate("预检状态：")}{({ starting: translate("启动中"), checking: translate("检查中"), cancelling: translate("取消中，等待线程退出"), cancelled: translate("已取消，线程已退出"), ready: translate("检查完成"), failed: translate("检查失败"), invalidated: translate("来源已变化，请重新检查") } as Record<string, string>)[inspection.phase]}{inspection.phase === 'checking' ? translate("；可继续选择或关闭面板") : ''}</p><button disabled={inspection.phase !== 'checking'} onClick={() => void cancelInspection().catch(e => setError(String(e)))}>{translate("取消本次检查")}</button></section>}{visibleCheck && <section aria-label={translate("导出选择检查")}><p role="status">{visibleCheck.complete ? translate("完整性检查通过") : translate("存在遗漏，完整导出受阻")} · {visibleCheck.issue_count} {translate("项诊断")}</p><p>{translate("包含已选作答的冻结原题；修改当前内容不会修改旧原题。检查不创建作业，保存前仍会重新核验。")}</p><ul>{visibleCheck.issues.map((issue: any, i: number) => <li key={i}>{issue.source === 'composition' ? translate("成稿范围") : issue.source === 'learning_material' ? issue.title : <>{issue.source === 'original_question' ? translate("冻结原题") : translate("当前内容")} · View {issue.view_id} {translate("· 版本")} {issue.revision} {translate("· 历史")} {issue.history_id}</>} · {issue.code}{issue.block_id ? translate(" · 段落 {0}", issue.block_id) : ''}{issue.fragment_id ? translate(" · 片段 {0}", issue.fragment_id) : ''}{issue.element_id ? translate(" · 元素 {0}", issue.element_id) : ''}{issue.node_path !== undefined ? translate(" · 节点 {0}", issue.node_path) : ''}</li>)}</ul>{visibleCheck.next_offset !== null && <button disabled={busy} onClick={() => void act(() => inspectSelection(visibleCheck.next_offset))}>{translate("加载更多诊断")}</button>}</section>}<button disabled={!canPrepare} onClick={() => void act(async () => { setJob(await hostRequest({ type: 'export.prepare', ...selection })) })}>{translate("固定快照并预览")}</button></>}
    {job && <><p role="status">{translate("导出状态：")}{job.phase} · {job.bytes ?? 0} {translate("字节")}{job.phase === 'failed' && job.reason ? ` · ${job.reason}` : ''}</p>{job.selection && <p>{translate("已固定范围版本")} {job.selection.composition_version ?? translate("尚未建立")} · {job.selection.state === 'complete' ? translate("完整工作版") : translate("部分工作版")} · {job.selection.unresolved_count} {translate("项缺项 ·")} {job.selection.omitted_count} {translate("个未完整选择片段")}</p>}{job.html && <iframe key={job.id} title={translate("固定快照离线预览")} sandbox="" srcDoc={job.html} onLoad={() => setLoadedPreview(job.id)} style={{ width: '100%', height: 300, border: '1px solid var(--line)' }} />}
      {job.issues?.length > 0 && <><p className="error">{translate("完整导出被以下遗漏阻止：")}</p><ul>{job.issues.map((issue: string, i: number) => <li key={i}>{issue}</li>)}</ul></>}
      <button disabled={busy || job.phase !== 'preview' || !job.html || loadedPreview !== job.id || job.sourceInvalid} onClick={() => void act(async () => { const next = await hostRequest<any>({ type: 'export.save', task_id, operation_id: job.id, partial }); if (!next.cancelled) setJob(next) })}>{partial ? translate("保存部分 HTML（含遗漏提示）") : translate("选择位置并保存 HTML")}</button>
      <button disabled={busy} onClick={() => void act(async () => { await status(job.id) })}>{translate("查询原导出结果")}</button>
      <button disabled={busy || !['preview', 'preparing', 'interrupted'].includes(job.phase)} onClick={() => void act(async () => { await hostRequest({ type: 'export.cancel', task_id, operation_id: job.id }); setJob(null) })}>{translate("取消并释放本次快照")}</button>
    </>}
    <details><summary>{translate("原导出作业（最近 20 项）")}</summary>{history.map(row => <div key={row.id}><button disabled={busy} onClick={() => void act(() => status(row.id))}>{translate("查看此原作业")}</button><span>{row.phase} · {row.pinned ? translate("资源仍保护") : translate("已结束")} · {row.reason ?? ''}</span>{row.phase === 'unknown' && <><button disabled={busy} onClick={() => void act(async () => { await hostRequest({ type: 'export.resolve', task_id, operation_id: row.id, acknowledge: true }); if (job?.id === row.id) setJob(null) })}>{translate("核对并结束未知作业（不重试、不删除成品）")}</button></>}{['interrupted', 'preview', 'preparing'].includes(row.phase) && <button disabled={busy} onClick={() => void act(async () => { await hostRequest({ type: 'export.cancel', task_id, operation_id: row.id }); if (job?.id === row.id) setJob(null) })}>{translate("取消此原作业")}</button>}</div>)}</details>
    <p className="muted">{translate("关闭面板会取消临时预检，不取消正式后台作业；可继续使用任务，再从原导出作业查看。需解除资源保护请明确取消。")}</p><button disabled={busy} onClick={() => void dismiss()}>{translate("关闭导出")}</button>
  </section></div>
}
