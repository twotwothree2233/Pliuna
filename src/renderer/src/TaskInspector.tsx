import { translate, language } from './i18n'
import { useLearningSubmission } from './use-learning-submission'
import { SubmissionRecovery } from './SubmissionRecovery'
import type { MaterialPosition } from '../../shared/learning-guidance'
import { type ReactNode, Fragment, useEffect, useRef, useState } from 'react'
import { usePageMotion } from './page-motion'
import type { LearningFormFeedbackPage, LearningFormFeedbackStatus, Snapshot, View } from '../../shared/types'
import { FeedbackProgress } from './FeedbackProgress'
import { renderExplanationMarkup } from '../../shared/formatted-content'
import { hostRequest } from './ModelSettings'
import { modelErrorMessage } from './model-errors'
import { RunOutcome } from './RunOutcome'
import { ContentReader } from './ContentReader'
import { isPlainTextMaterial, MaterialTextPreview } from './MaterialTextPreview'
import { LearningMaterialHelp } from './LearningMaterialHelp'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { binaryPreviewType } from '../../shared/material-formats'
import { WorkspaceIcon } from './WorkspaceIcon'
import { DialogFocus } from './Dialog'
import type { ModelRequest } from '../../shared/contracts.generated'
import { extractionCoverage, sourceFacts, sourceFieldLocations, type Provenance } from './source-facts'

type Kind = Extract<ModelRequest, { type: 'list' }>['input']['kind']
type Item = { id: string; display_name?: string; revision?: number; state?: string; result?: string; decision?: string; kind?: string; created_at?: string; media_type?: string; byte_length?: number }
type DerivedResults = { items: { resource_id: string; call_id: string; partial: boolean; plugin_version: string }[]; truncated: boolean }
type ReadResult = { data: unknown; metadata?: { provenance?: Provenance | null; derived_results?: DerivedResults }; representation?: string; next_cursor: string | null; truncated: boolean; content_version?: string }
type LibraryOptions = { version: number; onRefresh(): void; readOnly?: boolean; bound?(id: string): boolean; actions?(item: Item): ReactNode; onRemoved?(id: string): void }
export function RecordBrowser({ taskId, kind, label, initialId, initialRevision, followReferences = true, onComplete, onReturnToContent, answerActions, answers, materials, onGuide }: { onGuide?(position: MaterialPosition): void; taskId: string; kind: Kind; label: string; initialId?: string; initialRevision?: number; followReferences?: boolean; onComplete?(id: string): void; onReturnToContent?(): void; answerActions?(id: string): ReactNode; answers?: Snapshot['answers']; materials?: LibraryOptions }) {
  const [category, setCategory] = useState('全部')
  const [order, setOrder] = useState('默认顺序')
  const [items, setItems] = useState<Item[]>([]), [cursor, setCursor] = useState<string | null>(null)
  const [selection, setSelection] = useState<Item | null>(null), [detail, setDetail] = useState(''), [readCursor, setReadCursor] = useState<string | null>(null)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [receiptNotice, setReceiptNotice] = useState('')
  const [receiptBusy, setReceiptBusy] = useState(false), receiptCaller = useRef<string | null>(null)
  function cancelReceipt() {
    const caller = receiptCaller.current
    if (caller) { receiptCaller.current = null; window.pliuna.cancelReceipt(caller) }
  }
  function leaveReceipt() { cancelReceipt(); setReceiptBusy(false) }
  const [provenance, setProvenance] = useState<Provenance | null>(null), [originalCall, setOriginalCall] = useState<string | null>(null)
  const [derivedResults, setDerivedResults] = useState<DerivedResults | null>(null)
  const [listedTotal, setListedTotal] = useState(0)
  const [windowed, setWindowed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [linkedTarget, setLinkedTarget] = useState<{ kind: 'resource' | 'task_data'; id: string; revision?: number } | null>(null)
  const [query, setQuery] = useState(''), [status, setStatus] = useState('all'), [detailTab, setDetailTab] = useState('value')
  const detailPanel = useRef<HTMLElement>(null)
  usePageMotion(detailPanel, selection ? JSON.stringify([selection.id, detailTab]) : '')
  const [removal, setRemoval] = useState<Item | null>(null), [removing, setRemoving] = useState(false), [removeError, setRemoveError] = useState('')
  const materialSearch = useRef<HTMLInputElement>(null)
  useEffect(() => { if (initialId) void read({ id: initialId, revision: initialRevision }); else void load() }, [taskId, kind, initialId, initialRevision])
  const textWindow = useRef('')
  const generation = useRef(0)
  useEffect(() => { return () => { generation.current++; cancelReceipt() } }, [])
  const listVersion = useRef(materials?.version)
  useEffect(() => {
    if (!materials || listVersion.current === materials.version || selection || busy) return
    listVersion.current = materials.version
    void load()
  }, [materials?.version, selection, busy])
  async function load(more = false) {
    leaveReceipt()
    onComplete?.('')
    const current = ++generation.current; setBusy(true); setError('')
    try {
      const page = await hostRequest<{ items: Item[]; next_cursor: string | null }>({ type: 'task.query', task_id: taskId, query: { type: 'list', input: { kind, limit: 50, ...(more && cursor ? { cursor } : {}) } } })
      if (current !== generation.current) return
      setLoaded(true); setListedTotal(old => more ? old + page.items.length : page.items.length)
      setItems(old => more ? [...new Map([...old, ...page.items].map(item => [item.id, item])).values()].slice(-200) : page.items); setCursor(page.next_cursor)
      if (!more) { setSelection(null); setDetail(''); setReadCursor(null); setLinkedTarget(null); setProvenance(null); setOriginalCall(null); setDerivedResults(null) }
    } catch (e) { if (current === generation.current) setError(String(e)) }
    finally { if (current === generation.current) setBusy(false) }
  }
  async function removeMaterial() {
    if (!materials || materials.readOnly || !removal || removing) return
    setRemoving(true); setRemoveError('')
    try {
      await hostRequest({ type: 'material.delete', task_id: taskId, resource_id: removal.id, confirm: true })
      materials.onRemoved?.(removal.id)
      if (selection?.id === removal.id) { setSelection(null); setDetail('') }
      setItems(current => current.filter(item => item.id !== removal.id))
      setRemoval(null)
      materialSearch.current?.focus()
      materials.onRefresh()
      void load()
    } catch (error) {
      const code = (error as { code?: string }).code
      setRemoveError(code === 'IMPORT_NOT_FOUND' ? translate("此材料已不在当前任务。") : translate("未能确认删除。请重试，或刷新列表查看结果。"))
    } finally { setRemoving(false) }
  }
  function selectItem(item: Item, tab = 'value') {
    leaveReceipt()
    setSelection(item); setDetailTab(tab); textWindow.current = ''; setWindowed(false); setDetail(''); setReadCursor(null); setLinkedTarget(null); setProvenance(null); setOriginalCall(null); setDerivedResults(null); setReceiptNotice('')
  }
  function openItem(item: Item) {
    if (materials && (isPlainTextMaterial(item.media_type) || binaryPreviewType(item.display_name, item.media_type))) { setError(''); selectItem(item) }
    else void read(item)
  }
  async function read(item: Item, more = false, tab = 'value') {
    leaveReceipt()
    onComplete?.('')
    const current = ++generation.current; setBusy(true); setError('')
    if (!more) selectItem(item, tab)
    try {
      const result = await hostRequest<ReadResult>({ type: 'task.query', task_id: taskId, query: { type: 'read', input: { target: { kind, id: item.id, ...(item.revision ? { expected_revision: item.revision } : {}) }, ...(more && readCursor ? { cursor: readCursor } : {}) } } })
      if (current !== generation.current) return
      setProvenance(result.metadata?.provenance ?? (result.data as { provenance?: Provenance | null })?.provenance ?? null)
      setDerivedResults(result.metadata?.derived_results ?? (result.data as { derived_results?: DerivedResults })?.derived_results ?? null)
      const text = result.representation ? (result.data as { text: string }).text : JSON.stringify(result.data, null, 2)
      const next = more ? textWindow.current + text : text
      if (next.length > 256 * 1024) setWindowed(true)
      textWindow.current = next.slice(-256 * 1024); setDetail(textWindow.current); setReadCursor(result.next_cursor)
      if (!result.next_cursor) onComplete?.(item.id)
    } catch (e) { if (current === generation.current) { setError(String(e)); textWindow.current = ''; setDetail(''); setReadCursor(null); setProvenance(null); setDerivedResults(null) } }
    finally { if (current === generation.current) setBusy(false) }
  }
  async function checkPluginReceipt(item: Item) {
    leaveReceipt()
    const caller = crypto.randomUUID(); receiptCaller.current = caller
    const current = ++generation.current
    setReceiptBusy(true); setError(''); setReceiptNotice('')
    const owns = () => receiptCaller.current === caller && current === generation.current
    try {
      const result = await hostRequest<{ execution?: string; receipt_lookup?: string; receipt_cleanup?: string }>({ type: 'plugin.operation.status', task_id: taskId, operation_id: item.id }, caller)
      if (!owns()) return
      const cleanup = result.receipt_cleanup === 'unconfirmed' ? translate(" 查询进程退出尚未确认。")
        : result.receipt_cleanup === 'pending' ? translate(" 查询进程正在退出。") : ''
      if (result.execution === 'success' || result.execution === 'not_executed') {
        const confirmed = result.execution === 'success' ? translate("已确认原插件操作成功。") : translate("已确认原插件操作未执行。")
        receiptCaller.current = null
        const nextRead = read(item), refresh = generation.current
        await nextRead
        if (refresh === generation.current) setReceiptNotice(confirmed + cleanup)
      } else setReceiptNotice((({ not_registered: translate("此能力未登记可信回执提供方。"), no_receipt: translate("可信来源尚无原回执，可以稍后核对。"),
        invalid_receipt: translate("来源回执与原操作不匹配，结果仍未确认。"), provider_unavailable: translate("可信来源暂不可用，可以稍后核对。"),
        receipt_too_large: translate("原回执超出可保存范围，结果仍未确认。"), maintenance: translate("维护结束后可以再次核对。"),
      } as Record<string, string>)[result.receipt_lookup ?? ''] ?? translate("原插件操作仍待确认。")) + cleanup)
    } catch (error) {
      if (owns()) {
        if ((error as { code?: string }).code === 'PLUGIN_CALL_UNAVAILABLE') { setDetail(''); setReadCursor(null) }
        setError(String(error))
      }
    } finally { if (owns()) { receiptCaller.current = null; setReceiptBusy(false) } }
  }
  let references: { name: string; target: { kind: string; id: string; expected_revision?: number } }[] = []
  if (!windowed && followReferences && kind === 'task_data' && detail && !readCursor) { try { references = JSON.parse(detail).references ?? [] } catch { /* Incomplete text is not a JSON object. */ } }
  if (!windowed && followReferences && ['view_history', 'answer'].includes(kind) && detail && !readCursor) {
    try {
      const value = JSON.parse(detail), evidence = kind === 'answer' ? value.view_history?.evidence : value.evidence
      references = (evidence?.sources ?? []).flatMap((source: any) => (source.references ?? []).filter((ref: any) => ref.target.kind === 'resource').map((ref: any) => ({ ...ref, name: source.id + ' · ' + ref.name })))
    } catch { /* Evidence navigation requires a complete representation. */ }
  }
  let parsed: Record<string, any> | null = null
  if (detail && !readCursor && !windowed) { try { const value = JSON.parse(detail); if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value } catch { /* Partial records remain available as raw text. */ } }
  const filtered = items.filter(item => (category === '全部' || resourceCategory(item) === category) && (status === 'all' || (item.state ?? item.decision) === status) && [item.id, item.display_name, item.kind, item.state, item.result].some(value => value?.toLowerCase().includes(query.toLowerCase())))
  if (order === '名称') filtered.sort((first, second) => (first.display_name ?? '').localeCompare(second.display_name ?? '', language()))
  if (order === '大小') filtered.sort((first, second) => (second.byte_length ?? 0) - (first.byte_length ?? 0))
  const bound = materials?.bound
  if (order === '已绑定优先' && bound) filtered.sort((first, second) => Number(bound(second.id)) - Number(bound(first.id)))
  const statuses = [...new Set(items.map(item => item.state ?? item.decision).filter((value): value is string => !!value))]
  const rawRecord = <pre>{detail}</pre>
  const answerIndex = answers?.findIndex(answer => answer.id === selection?.id) ?? -1
  const previousAnswer = answerIndex > 0 ? answers?.[answerIndex - 1] : undefined
  const textMaterial = !!materials && isPlainTextMaterial(selection?.media_type)
  const binaryPreview = materials && selection && binaryPreviewType(selection.display_name, selection.media_type)
  const showOriginal = !materials || detailTab === 'source'
  const recordDetail = selection && <article ref={detailPanel} className={'record-detail' + (materials ? ' material-detail' : '')} aria-label={materials ? translate("材料详情") : label + translate("全文")}>
    {!materials && <header className="record-detail-heading"><h4>{selection.display_name ?? (kind === 'task_data' ? translate("数据值") : recordTitle(kind))}{selection.revision ? ` · r${selection.revision}` : ''}</h4><span className="mono">{selection.id}</span></header>}
    {materials ? <>
      <nav className="record-detail-tabs" aria-label={translate("材料详情视图")}>
        <button aria-pressed={detailTab === 'value'} onClick={() => setDetailTab('value')}>{translate("正文")}</button>
        <button aria-pressed={detailTab === 'source'} disabled={busy} onClick={() => { if ((textMaterial || binaryPreview) && !detail) void read(selection, false, 'source'); else setDetailTab('source') }}>{translate("来源与记录")}</button>
      </nav>
      <div className="material-preview-body" hidden={detailTab !== 'value'}>
        {textMaterial ? <MaterialTextPreview key={selection.id} taskId={taskId} resourceId={selection.id} name={selection.display_name} onGuide={onGuide} />
          : binaryPreview && selection.byte_length !== undefined ? <MaterialBinaryPreview key={selection.id} taskId={taskId} resourceId={selection.id} name={selection.display_name!} mime={binaryPreview} byteLength={selection.byte_length} onGuide={onGuide} />
          : busy ? <p role="status" className="record-caption">{translate("正在读取正文…")}</p>
          : parsed?.content?.type === 'json' ? <RecordValue value={parsed.content.value} />
          : !error && <p className="muted">{translate("此文件暂不支持正文预览。")}</p>}
        {detailTab === 'value' && onGuide && <LearningMaterialHelp key={selection.id} taskId={taskId} resourceId={selection.id} revision={materials.version} />}
      </div>
      {detailTab === 'source' && <>
        <RecordValue value={{ [translate('格式')]: selection.media_type ?? translate("未知"), [translate('大小')]: selection.byte_length === undefined ? translate("未知") : formatBytes(selection.byte_length), [translate('保存时间')]: formatTime(selection.created_at), [translate('资源身份')]: selection.id }} />
        {!!detail && <details className="record-raw"><summary>{translate("只读原记录")}</summary>{rawRecord}
          {windowed && <p className="record-caption">{translate("只显示最近读取的记录片段。")}</p>}
          {readCursor && <button disabled={busy} onClick={() => void read(selection, true)}>{translate("继续读取原记录")}</button>}
        </details>}
      </>}
    </> : parsed && kind === 'task_data' ? <>
      <nav className="record-detail-tabs" aria-label={translate("数据展示方式")}>{[['value', translate("数据值")], ['raw', translate("原始 JSON")], ['schema', translate("结构")]].map(([id, title]) => <button key={id} aria-pressed={detailTab === id} onClick={() => setDetailTab(id!)}>{title}</button>)}</nav>
      {detailTab === 'value' ? <><RecordValue value={parsed.value} /><details className="record-raw"><summary>{translate("只读原记录")}</summary>{rawRecord}</details></> : detailTab === 'schema' ? <pre>{JSON.stringify(parsed.schema, null, 2)}</pre> : rawRecord}
      <p className="muted">{translate("当前读取版本 r")}{parsed.revision} {translate("· 修改数据仍需授权。")}</p>
    </> : parsed && kind === 'answer' ? <>
      <p className="record-caption">{translate("已提交 · 只读 ·")} {formatTime(selection.created_at)}{parsed.view_history && translate(" · 原题版本 v{0}", parsed.view_history.revision)}</p>
      <RecordValue value={parsed.value} />
      {parsed.view_history && <details><summary>{translate("当时的题目与保存依据")}</summary><p>{translate("表单")} {parsed.form_id} {translate("· 保留提交时版本，不运行旧界面。")}</p>{parsed.view_history.bundle?.html && <p>{plainMarkup(parsed.view_history.bundle.html).slice(0, 4000)}</p>}<p className="mono">{parsed.view_history_id}</p></details>}
      {parsed.view_history?.bundle_resource_id && <ReadDisclosure title={translate("原题定义")}><p className="muted">{translate("只读查看提交时保存的界面定义，不执行其中的表单。")}</p><RecordBrowser key={parsed.view_history.bundle_resource_id} taskId={taskId} kind="resource" label={translate("提交时原题")} initialId={parsed.view_history.bundle_resource_id} followReferences={false} /></ReadDisclosure>}
      {previousAnswer && <ReadDisclosure title={translate("与上一次作答对照")}><p className="record-caption">{formatTime(previousAnswer.created_at)}</p>{previousAnswer.truncated ? <RecordBrowser taskId={taskId} kind="answer" label={translate("上一次完整作答")} initialId={previousAnswer.id} followReferences={false} /> : <RecordValue value={previousAnswer.value} />}</ReadDisclosure>}
      <details className="record-raw"><summary>{translate("只读原记录")}</summary>{rawRecord}</details>
    </> : parsed && kind === 'resource' ? <>
      <nav className="record-detail-tabs" aria-label={translate("资源展示方式")}>{[['value', translate("预览")], ['source', translate("来源与记录")]].map(([id, title]) => <button key={id} aria-pressed={detailTab === id} onClick={() => setDetailTab(id!)}>{title}</button>)}</nav>
      {detailTab === 'source' ? <><RecordValue value={{ [translate('格式')]: parsed.media_type ?? selection.media_type ?? translate("未知"), [translate('大小')]: formatBytes(parsed.byte_length ?? selection.byte_length ?? 0), [translate('保存时间')]: formatTime(parsed.created_at ?? selection.created_at), [translate('原始身份')]: selection.id }} /><details className="record-raw"><summary>{translate("只读原记录")}</summary>{rawRecord}</details></> : <>
        {parsed.content?.type === 'text' ? <p className="record-value-text">{parsed.content.text}</p> : parsed.content?.type === 'json' ? <RecordValue value={parsed.content.value} /> : typeof parsed.text === 'string' ? <p className="record-value-text">{parsed.text}</p> : <p className="muted">{translate("已保存此资源。当前格式暂不支持直接预览，可查看来源与记录。")}</p>}
        <details className="record-raw"><summary>{translate("只读原记录")}</summary>{rawRecord}</details>
      </>}
    </> : parsed && kind === 'run' ? <><dl className="run-facts"><div><dt>{translate("状态")}</dt><dd>{stateLabel(String(parsed.state))}</dd></div><div><dt>{translate("开始")}</dt><dd>{formatTime(parsed.created_at)}</dd></div><div><dt>{translate("结束")}</dt><dd>{formatTime(parsed.ended_at) || translate("尚未结束")}</dd></div></dl><div className="run-reading-outcome"><h4>{translate("运行结果")}</h4><p>{parsed.primary_reason === 'fixture_complete' ? translate("开发夹具已结束；内容来自本机示例。") : parsed.primary_reason === 'model_stop' ? translate("模型已交还控制权。具体动作与交付结果可在下方核对。") : modelErrorMessage(parsed.primary_reason ?? parsed.wait_reason ?? translate("运行中"))}</p><small className="mono">{parsed.primary_reason ?? parsed.wait_reason}</small></div><ReadDisclosure title={translate("动作结果与用量")}><RunOutcome taskId={taskId} run={{ id: selection.id, state: String(parsed.state ?? ''), primary_reason: parsed.primary_reason, wait_reason: parsed.wait_reason, budget_json: JSON.stringify(parsed.budget ?? {}) }} /></ReadDisclosure><details className="record-raw"><summary>{translate("只读原记录")}</summary>{rawRecord}</details></> : rawRecord}
    {kind === 'call' && parsed?.execution === 'unknown' && typeof parsed.capability_id === 'string' && parsed.capability_id.startsWith('plugin:') && <button disabled={busy || receiptBusy} onClick={() => void checkPluginReceipt(selection)}>{receiptBusy ? translate("正在核对原插件回执…") : translate("核对原插件回执")}</button>}
    {receiptNotice && <p role="status">{receiptNotice}</p>}
    {kind === 'answer' && <>{onReturnToContent && <div className="inline-actions"><button onClick={onReturnToContent}>{translate("回到当前内容")}</button></div>}{answerActions?.(selection.id)}</>}
    {!materials && <>{windowed && <p className="notice">{translate("为限制内存，仅显示末尾 256K 字符；旧片段已读但不再显示，可重新查询原记录。")}</p>}
    {readCursor ? <><p className="muted">{translate("当前为 JSON 文本片段，不是完整对象。")}</p><button disabled={busy} onClick={() => void read(selection, true)}>{translate("继续读取全文")}</button></> : detail && <p role="status" className="record-caption">{translate("全文读取完成")}</p>}
    <div className="inline-actions"><button disabled={busy} onClick={() => void read(selection)}>{translate("重新查询原记录")}</button>{!initialId && <button disabled={busy} onClick={() => { leaveReceipt(); generation.current++; setSelection(null); setDetail(''); onComplete?.('') }}>{translate("收起详情")}</button>}{initialRevision !== undefined && <button disabled={busy} onClick={() => void read({ id: selection.id })}>{translate("查看当前版本（不更新引用）")}</button>}</div></>}
    {materials && detailTab === 'source' && error && <button disabled={busy} onClick={() => void read(selection, false, 'source')}>{translate("重新读取原记录")}</button>}
    {references.filter(reference => reference.target.kind === 'resource' || reference.target.kind === 'task_data').map(reference => <button key={reference.name} disabled={busy} onClick={() => setLinkedTarget({ kind: reference.target.kind as 'resource' | 'task_data', id: reference.target.id, revision: reference.target.expected_revision })}>{translate("查看引用")}{reference.target.kind === 'resource' ? translate("资源") : translate("数据")}：{reference.name}{reference.target.expected_revision !== undefined ? translate(" · 绑定 r{0}", reference.target.expected_revision) : ''}</button>)}
    {showOriginal && followReferences && provenance && <section aria-label={translate("派生材料来源")}><h4>{translate("派生材料来源")}</h4><details><summary>{translate("来源绑定说明")}</summary><p className="muted">{translate("原件身份与原 Call 已按保存事实核对。这是保存的来源绑定，不是本次重新提取或对原件语义的认证。页码和提取文字由工具报告，不代表内容已核实；仅导航，不自动读取、重新解析或启动模型。")}</p></details><p>{translate("插件版本")} {provenance.plugin_version} · {provenance.pages.length} {translate("个页面索引 ·")} {extractionCoverage(provenance.partial)}</p>{provenance.notice && <p role="status">{provenance.notice}</p>}<details><summary>{translate("宿主登记的来源事实")}</summary><dl>{sourceFacts(provenance).map(row => <div key={row.label}><dt>{row.label}</dt><dd className="mono">{row.value}</dd></div>)}</dl><p>{translate("这里只展示来源导航返回的字段；派发、执行与交付状态请查看原 Call，不从来源摘要推导全部业务已完成。")}</p></details><details><summary>{translate("各项来源字段在哪里")}</summary><dl>{sourceFieldLocations.map(row => <div key={row.label}><dt>{translate(row.label)}</dt><dd>{translate(row.location)}</dd></div>)}</dl><p>{translate("字段未返回不等于事实矛盾；尚未读取不能声称已经核对。精确参数在执行记录的 material.derived 原事件中按原 ID 查询。")}</p></details><button disabled={busy} onClick={() => setLinkedTarget({ kind: 'resource', id: provenance.input.id })}>{translate("查看派生原件")}</button><button disabled={busy} onClick={() => setOriginalCall(provenance.call_id)}>{translate("查看派生原 Call")}</button><details><summary>{translate("工具报告的页面字节索引")}</summary><p>{translate("start / end 为提取文本的 UTF-8 字节范围 [start, end)，不是原 PDF 的字节偏移。页码与文本语义均为工具报告，宿主只核对结构、边界及来源绑定。")}</p><pre>{JSON.stringify(provenance.pages, null, 2)}</pre></details></section>}
    {showOriginal && followReferences && !!derivedResults?.items.length && <section aria-label={translate("已有派生结果")}><h4>{translate("已有派生结果（最近 20 项）")}</h4><details><summary>{translate("派生结果说明")}</summary><p className="muted">{translate("每次解析是独立结果，不覆盖旧结果。选择只读查看不会重新解析或调用模型。未标记部分结果也不保证语义完整；是否适合当前问题仍需读取结果判断。")}</p></details>{derivedResults.items.map((item, index) => <button key={item.resource_id} disabled={busy} onClick={() => setLinkedTarget({ kind: 'resource', id: item.resource_id })}>{translate("查看派生结果")} {index + 1} · {item.partial ? translate("部分结果") : translate("工具未标记部分")} · v{item.plugin_version}</button>)}{derivedResults.truncated && <p>{translate("还有更早结果，请在事件记录中查询 material.derived；这里只显示最近 20 项。")}</p>}</section>}
    {kind === 'resource' && (!materials || (textMaterial && showOriginal)) && <ReadDisclosure title={translate("正文分段读取")}><ContentReader key={selection.id} taskId={taskId} resourceId={selection.id} hasPages={!!provenance?.pages.length} /></ReadDisclosure>}
    {showOriginal && linkedTarget && <RecordBrowser key={`${linkedTarget.kind}:${linkedTarget.id}:${linkedTarget.revision}`} taskId={taskId} kind={linkedTarget.kind} label={linkedTarget.kind === 'resource' ? translate("引用资源") : translate("引用数据")} initialId={linkedTarget.id} initialRevision={linkedTarget.revision} followReferences={false} />}
    {showOriginal && originalCall && <RecordBrowser key={originalCall} taskId={taskId} kind="call" label={translate("派生原 Call")} initialId={originalCall} followReferences={false} />}
  </article>
  const listSearch = <input ref={materials ? materialSearch : undefined} type="search" aria-label={translate("搜索{0}已加载记录", label)} placeholder={materials ? translate("搜索已加载材料…") : translate("搜索已加载记录…")} value={query} onChange={event => setQuery(event.target.value)} />
  return <section aria-label={label + translate("分页浏览")} className={materials ? 'record-browser material-list' : 'record-browser'}>
    {materials ? <div className="record-tools material-list-tools">
      <div className="material-search"><WorkspaceIcon name="search" />{listSearch}</div>
      <button aria-label={translate("刷新{0}", label)} disabled={busy} onClick={() => { listVersion.current = materials.version; materials.onRefresh(); void load() }}>{translate("刷新列表")}</button>
    </div> : <>
      <header className="section-heading"><h3>{label}</h3><button disabled={busy} onClick={() => void load()}>{translate("刷新")}{label}</button></header>
      {!initialId && <div className="record-tools">{listSearch}{statuses.length > 1 && <select aria-label={translate("{0}状态筛选", label)} value={status} onChange={event => setStatus(event.target.value)}><option value="all">{translate("全部状态")}</option>{statuses.map(value => <option key={value} value={value}>{stateLabel(value)}</option>)}</select>}</div>}
      <details className="record-help"><summary>{translate("读取范围与记录说明")}</summary><p>{translate("每页最多 50 条，按创建顺序读取；无时间字段按保存顺序。列表为实时结果，最多保留最近加载的 200 项。搜索与状态筛选只覆盖已加载记录，查看不会执行或批准操作。")}</p>{['view_history', 'answer'].includes(kind) && <p>{translate("发布时保存的依据不代表材料已核实。未声明数据和可变引用目标不会递归冻结，不以当前数据替代历史。")}</p>}</details>
    </>}
    {materials?.actions && <div className="study-library-filter" aria-label={translate("筛选已加载资料")}>
      {['全部', 'PDF', '文本', '图片', '音频', '其他'].map(value => <button key={value} aria-pressed={category === value} onClick={() => setCategory(value)}>{translate(value)}</button>)}
      <select aria-label={translate("已加载资料排序")} value={order} onChange={event => setOrder(event.target.value)}>
        {['默认顺序', '已绑定优先', '名称', '大小'].map(value => <option key={value} value={value}>{translate(value)}</option>)}
      </select>
    </div>}
    {initialRevision !== undefined && <p className="notice">{translate("引用绑定版本 r")}{initialRevision}{translate("；不自动跟随或保存旧版全文。查看当前版本不会修改引用。")}</p>}
    {error && <p role="alert" className="error">{error}{translate("。内容变化时请刷新列表并重新读取，不能拼接旧片段。")}</p>}
    <div className="object-list record-rows">{filtered.map(item => {
      const row = <button className="record-row" disabled={busy} aria-expanded={selection?.id === item.id} onClick={() => { if (selection?.id === item.id) { leaveReceipt(); generation.current++; setSelection(null); setDetail(''); onComplete?.('') } else openItem(item) }}>
        {materials?.bound ? <span className="study-resource-type" data-type={resourceCategory(item)}>{translate(resourceCategory(item))}</span> : materials && <WorkspaceIcon name="doc" />}
        <span className="record-row-main"><strong>{item.display_name ?? (kind === 'answer' ? translate("第 {0} 次提交", listedTotal - items.length + items.indexOf(item) + 1) : item.kind ?? recordTitle(kind))}</strong>{!materials && <small className="mono">{item.id}</small>}</span>
        <span className="record-row-meta">{[formatTime(item.created_at), item.revision ? `r${item.revision}` : '', item.byte_length === undefined ? '' : formatBytes(item.byte_length)].filter(Boolean).join(' · ')}{!materials && <small>{stateLabel(item.state ?? item.decision ?? '')}{item.result ? ` · ${item.result}` : ''}</small>}</span>
        <span aria-hidden="true" className="record-chevron">{selection?.id === item.id ? '⌄' : '›'}</span>
      </button>
      return <Fragment key={item.id}>
        {materials ? <div className="material-list-row" role="group" aria-label={item.display_name ?? translate("材料")}>
          {row}{materials.actions?.(item)}<button className="material-delete-button" disabled={busy || materials.readOnly} onClick={() => { setRemoveError(''); setRemoval(item) }}>{translate("删除")}</button>
        </div> : row}
        {selection?.id === item.id && recordDetail}
      </Fragment>
    })}</div>
    {removal && <DialogFocus><div className="overlay"><section className="modal material-delete-dialog" role="dialog" aria-modal="true" aria-label={translate("删除材料")} onKeyDown={event => { if (event.key === 'Escape' && !removing) { event.stopPropagation(); setRemoval(null) } }}>
      <h2>{translate("删除材料？")}</h2>
      <p><strong>{removal.display_name ?? translate("此材料")}</strong>{translate("将从任务材料中移除。新请求不会再附带它，历史引用仍可查看。")}</p>
      {removeError && <p role="alert" className="error">{removeError}</p>}
      <div className="inline-actions"><button disabled={removing} onClick={() => setRemoval(null)}>{translate("取消")}</button><button className="material-delete-confirm" disabled={removing} onClick={() => void removeMaterial()}>{removing ? translate("正在删除…") : translate("确认删除")}</button></div>
    </section></div></DialogFocus>}
    {initialId && !filtered.some(item => item.id === selection?.id) && recordDetail}
    {busy && !detail && <p className="record-caption">{translate("正在读取…")}</p>}
    {!busy && !filtered.length && !!items.length && <p role="status" className="muted">{translate("已加载记录中没有匹配项。")}</p>}
    {cursor && <button className="record-more" disabled={busy} onClick={() => void load(true)}>{materials ? translate("加载更多材料") : translate("加载更多{0}", label)}</button>}
    {loaded && !items.length && <p role="status" className={materials ? 'material-empty' : 'muted'}>{materials ? translate("暂无材料") : translate("没有可用的{0}记录", label)}</p>}
    {!materials && !!items.length && !cursor && <p role="status" className="record-caption">{label}{translate("已加载到底 · 已遍历")} {listedTotal} {translate("条，当前显示")} {items.length} {translate("条")}</p>}
  </section>
}

export function RecordValue({ value }: { value: unknown }) {
  if (value === null || typeof value !== 'object') return <p className="record-value-text">{value === null ? 'null' : String(value ?? '')}</p>
  const entries = Object.entries(value)
  if (!entries.length) return <p className="muted">{Array.isArray(value) ? translate("空列表") : translate("空对象")}</p>
  return <table className="record-values"><tbody>{entries.map(([key, entry]) => <tr key={key}><th scope="row">{key}</th><td>{entry !== null && typeof entry === 'object' ? JSON.stringify(entry, null, 2) : String(entry)}</td></tr>)}</tbody></table>
}
export function formatTime(value?: string) { return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(language(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '' }
export function formatBytes(bytes: number) { return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB` }
function recordTitle(kind: Kind) { return ({ task_data: translate("数据对象"), answer: translate("正式作答"), resource: translate("任务资源"), run: translate("任务运行"), action: translate("动作"), approval: translate("审批"), call: translate("工具调用"), message: translate("消息"), event: translate("事件"), view_history: translate("界面历史") } as Partial<Record<Kind, string>>)[kind] ?? translate("记录") }
function stateLabel(state: string) { return ({ completed: translate("已完成"), running: translate("运行中"), waiting: translate("等待中"), success: translate("已完成"), interrupted: translate("已中断"), failed: translate("失败"), cancelled: translate("已取消"), ended: translate("已结束"), approve: translate("已批准"), deny: translate("已拒绝") } as Record<string, string>)[state] ?? state }

export function TaskData({ snapshot }: { snapshot: Snapshot }) {
  return <section className="inspector task-reading" aria-label={translate("任务数据查看器")}>
    <header className="task-page-heading"><h2>{translate("任务数据")}</h2><p>{snapshot.task_data.total} {translate("个结构化对象 · 当前保存版本")}</p></header>
    {!snapshot.task_data.total && <div className="empty-state"><h3>{translate("尚无任务数据")}</h3><p>{translate("Agent 保存的结构化对象会显示在这里。")}</p></div>}
    <RecordBrowser taskId={snapshot.task.id} kind="task_data" label={translate("全部任务数据")} />
  </section>
}

function FormFeedback({ taskId, answerId, messageId, onExport }: { taskId: string; answerId: string; messageId: string; onExport(answerId: string, feedbackId: string): void }) {
  const [page, setPage] = useState<LearningFormFeedbackPage | null>(null)
  const [pending, setPending] = useState(true), [error, setError] = useState(false)
  const generation = useRef(0)
  async function read(cursor?: string) {
    const turn = ++generation.current
    setPending(true); setError(false)
    try {
      const next = await hostRequest<LearningFormFeedbackPage | null>({ type: 'host.learning.form-feedback', task_id: taskId, answer_id: answerId, message_id: messageId, ...(cursor ? { cursor } : {}) })
      if (generation.current !== turn) return
      if (next?.message_id !== messageId) { setPage(null); setError(true); return }
      setPage(previous => previous?.message_id === next.message_id && cursor ? { ...next, text: previous.text + next.text } : next)
    } catch { if (generation.current === turn) setError(true) }
    finally { if (generation.current === turn) setPending(false) }
  }
  useEffect(() => { void read(); return () => { generation.current++ } }, [taskId, answerId, messageId])
  return <section aria-label={translate("作答反馈")}>
    <h5>{translate("作答反馈")}</h5>
    {page && <div className="task-reply-text task-reply-markup formatted-content" dangerouslySetInnerHTML={{ __html: renderExplanationMarkup(page.text) }} />}
    {page && !error && <button type="button" onClick={() => onExport(answerId, messageId)}>{translate("导出这份反馈")}</button>}
    {pending && <p role="status">{translate("正在读取反馈…")}</p>}
    {error && <p role="alert">{translate("反馈暂时无法读取。")}</p>}
    {!pending && (error || page?.next_cursor) && <button type="button" onClick={() => void read(error ? undefined : page?.next_cursor ?? undefined)}>{error ? translate("重新读取反馈") : translate("继续读取反馈")}</button>}
  </section>
}

function resourceCategory(item: Item) {
  const type = item.media_type ?? ''
  if (binaryPreviewType(item.display_name, type) === 'application/pdf') return 'PDF'
  if (type.startsWith('image/')) return '图片'
  if (type.startsWith('audio/')) return '音频'
  if (isPlainTextMaterial(type) || type.startsWith('text/')) return '文本'
  return '其他'
}

export function AnswerHistory({ snapshot, modelId, onReturnToContent, onAccepted, continueDisabled, initialId, feedbackId, onCloseTarget, locateRequest, onExportFeedback }: { snapshot: Snapshot; modelId: string; onReturnToContent(): void; onAccepted(): void; continueDisabled: boolean; initialId?: string; feedbackId?: string; onCloseTarget(): void; locateRequest(requestId: string): void; onExportFeedback(answerId: string, feedbackId: string): void }) {
  const targetHeading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { if (initialId) targetHeading.current?.focus() }, [initialId])
  return <section className="inspector history task-reading" aria-label={translate("作答记录查看器")}>
    <header className="task-page-heading"><h2 ref={targetHeading} tabIndex={-1}>{translate("作答记录")}</h2><p>{snapshot.answer_total} {translate("份正式提交 · 保留当时题目与答案")}</p></header>
    {!snapshot.answer_total && <div className="empty-state"><h3>{translate("尚无正式作答")}</h3><p>{translate("完成内容中的练习并明确提交后，可以在这里回看。")}</p><button onClick={onReturnToContent}>{translate("前往内容")}</button></div>}
    {initialId && <button type="button" onClick={onCloseTarget}>{translate("查看全部作答")}</button>}
    <RecordBrowser key={initialId ?? ''} taskId={snapshot.task.id} kind="answer" label={initialId ? translate("原作答") : translate("全部作答")} initialId={initialId} onReturnToContent={onReturnToContent}
      answerActions={answerId => <HistoricalFeedbackSubmission key={answerId} snapshot={snapshot} answerId={answerId} messageId={answerId === initialId ? feedbackId : undefined}
        modelId={modelId} disabled={continueDisabled} onAccepted={onAccepted} locateRequest={locateRequest} onExport={onExportFeedback} />} answers={snapshot.answers} />
  </section>
}

function HistoricalFeedbackSubmission({ snapshot, answerId, messageId, modelId, disabled, onAccepted, locateRequest, onExport }: { snapshot: Snapshot; answerId: string; messageId?: string; modelId: string; disabled: boolean; onAccepted(): void; locateRequest(requestId: string): void; onExport(answerId: string, feedbackId: string): void }) {
  const taskId = snapshot.task.id
  const [read, setRead] = useState<{ phase: 'loading' | 'ready' | 'unavailable' | 'failed'; value?: LearningFormFeedbackStatus }>({ phase: 'loading' })
  const [refresh, refreshStatus] = useState(0)
  const submission = useLearningSubmission(taskId, ['historical-feedback', answerId], { onAccepted: () => { refreshStatus(n => n + 1); onAccepted() } })
  useEffect(() => {
    let disposed = false, timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try {
        const result = await hostRequest<LearningFormFeedbackStatus | null>({ type: 'host.learning.form-feedback.status', task_id: taskId, answer_id: answerId })
        if (!disposed) setRead(previous => result?.answer_id === answerId && Object.hasOwn(result, 'latest_request')
          && (result.latest_request === null || typeof result.latest_request?.request_id === 'string')
          ? { phase: 'ready', value: result }
          : { phase: 'unavailable', value: previous.value })
      } catch { if (!disposed) setRead(previous => ({ phase: 'failed', value: previous.value })) }
      if (!disposed) timer = setTimeout(read, 2750)
    }
    void read()
    return () => { disposed = true; clearTimeout(timer) }
  }, [taskId, answerId, snapshot.workspace_generation, snapshot.runtime_epoch, snapshot.harness?.cursor, refresh])
  function submit() {
    void submission.submit({ type: 'request.submit', task_id: snapshot.task.id, expected_epoch: snapshot.runtime_epoch, request_key: crypto.randomUUID(),
      text: translate("请根据原题和正式作答提供反馈。说明理由，并给出下一步练习建议。"),
      model_config_id: modelId, resource_ids: [], import_ids: [], learning_feedback: { answer_id: answerId } })
  }
  const selected = messageId ?? read.value?.feedback?.message_id
  const progress = read.value?.latest_request
  return <div className="historical-feedback"><button type="button" disabled={disabled || submission.busy || !!submission.pending} onClick={submit}>{translate("基于已保存作答继续")}</button>
    <SubmissionRecovery submission={submission} retryDisabled={disabled} />
    {submission.notice && <p role="status">{submission.notice}</p>}
    {read.phase === 'loading' && <p role="status">{translate("正在核对反馈请求状态…")}</p>}
    {read.phase === 'ready' && read.value?.latest_request === null && !read.value.feedback && <p role="status">{translate("尚未请求反馈")}</p>}
    {read.phase === 'failed' && <p role="status">{translate("暂时无法核对反馈请求状态。")}</p>}
    {read.phase === 'unavailable' && <p role="status">{translate("反馈请求状态暂不可用。")}</p>}
    {progress && <FeedbackProgress progress={progress} confirmed={progress.request_id === read.value?.feedback?.request_id} locate={locateRequest} />}
    {selected && <FormFeedback key={selected} taskId={taskId} answerId={answerId} messageId={selected} onExport={onExport} />}
  </div>
}

export function ExecutionHistory({ snapshot }: { snapshot: Snapshot }) {
  return <section className="inspector task-reading" aria-label={translate("执行记录查看器")}>
    <header className="task-page-heading"><h2>{translate("执行记录")}</h2><p>{translate("按运行查看结果，展开核对消息、动作和审批。")}</p></header>
    {!snapshot.runs.length && <div className="empty-state"><h3>{translate("尚无执行记录")}</h3><p>{translate("发送第一条请求后，就能查看运行过程。")}</p></div>}
    <RecordBrowser taskId={snapshot.task.id} kind="run" label={translate("全部运行")} />
    <div className="execution-categories">{([['message', translate("全部消息")], ['action', translate("原动作")], ['approval', translate("原审批")], ['call', translate("原工具调用")], ['event', translate("全部事件")], ['view_history', translate("界面历史依据")]] as const).map(([kind, label]) => <ExecutionCategory key={kind} taskId={snapshot.task.id} kind={kind} label={label} />)}</div>
  </section>
}
function ExecutionCategory({ taskId, kind, label }: { taskId: string; kind: Kind; label: string }) {
  const [open, setOpen] = useState(false)
  return <details className="execution-category" onToggle={event => setOpen(event.currentTarget.open)}><summary>{label}</summary>{open && <RecordBrowser taskId={taskId} kind={kind} label={label} />}</details>
}

function plainMarkup(html: string) { return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() }
export function viewTitle(view: View, index: number) {
  const heading = view.bundle.html.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1]
  return heading ? plainMarkup(heading).slice(0, 80) || translate("内容 {0}", index + 1) : translate("内容 {0}", index + 1)
}

function ReadDisclosure({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={event => setOpen(event.currentTarget.open)}><summary>{title}</summary>{open && children}</details>
}
