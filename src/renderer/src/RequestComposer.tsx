import { translate } from './i18n'
import {useContext,useEffect,useId,useLayoutEffect,useRef,useState,type RefObject} from 'react'
import { MessageComposer } from './MessageActions'
import { useSubmissionWorkspace } from './submission-workspace'
import { PassageList } from './PassageList'
import { WorkspaceIcon } from './WorkspaceIcon'
import { requestStateLabel } from './RunOutcome'
import { formatTime } from './TaskInspector'
import type { LibraryItem, LibraryPage } from '../../shared/library'
import { useLearningSubmission } from './use-learning-submission'
import { useWindowDraft } from './use-window-draft'
import { AgentInput, isAgentCommand, StudyPrompts, useAgentDraft } from './StudyWorkspace'
import { SubmissionRecovery } from './SubmissionRecovery'
import {hostRequest} from './ModelSettings'
import {AgentDialog} from './Dialog'
import type { MaterialImportFact } from '../../shared/types'
import { materialWrite, useUnknownMaterialWrite, type MaterialWrites } from './material-writes'
import type {RequestQueueState} from './task-status'
import type { GuidanceSelection, HelpMode } from '../../shared/learning-guidance'
import type { IpcRequest } from '../../shared/contracts.generated'
import type { LearningFragmentRef, LearningMaterialFocus } from '../../shared/learning-presentation'
type Row=Record<string,any>
type Submission = Extract<IpcRequest, { type: 'request.submit' }>
const nativeDraftSizing = CSS.supports('field-sizing', 'content')
function measureDraft(input: HTMLTextAreaElement) {
 if (!input.getClientRects().length) return
 const scroll = input.scrollTop
 input.style.height = '0px'
 input.style.height = `${input.scrollHeight}px`
 input.scrollTop = scroll
}

const labels = ():Record<string,string>=> ({queued:translate("等待材料／排队"),confirmation_required:translate("需要本人确认"),started:translate("已启动"),cancelled:translate("已取消"),rejected:translate("已拒绝")})
export type MaterialDraft = { key: string; focus: LearningMaterialFocus; label: string; quote?: string }
export type NoteDraft = Omit<import('../../shared/annotations').NoteReference, 'passage_index'> & { passage?: import('../../shared/learning-presentation').LearningPassage }
export function RequestComposer({children,taskId,thread,hidden,epoch,isCurrent,active,text,setText,modelId,busy,run,composer,onDirty,materialWrites,refresh,recoveryId,onRecovery,onQueueChange,guidance,setGuidance,onAccepted,currentMaterial,noteDrafts=[],clearNote,materialDrafts=[],clearMaterialFocus,materialRevision,clarificationId,clearClarification}:{children?:React.ReactNode;taskId:string;thread?:string;hidden?:boolean;epoch:string;isCurrent():boolean;active:boolean;text:string;setText:(value:string)=>void;modelId:string;busy:boolean;run?:string;composer:RefObject<HTMLTextAreaElement|null>;onDirty:(id:string,value:boolean)=>void;materialWrites:MaterialWrites;refresh:()=>Promise<void>;recoveryId?:string;onRecovery:(id?:string)=>void;onQueueChange:(state:RequestQueueState)=>void;onAccepted():void;currentMaterial?:LearningFragmentRef;materialRevision?:string;clarificationId?:string;clearClarification?():void;noteDrafts?:NoteDraft[];clearNote?(id?:string):void;materialDrafts?: MaterialDraft[];clearMaterialFocus?(item?: MaterialDraft):void;guidance?:GuidanceSelection;setGuidance?:(value?:GuidanceSelection)=>void}){
 const [imports,setImports]=useState<Row[]>([]),[importBefore,setImportBefore]=useState<number|null>(null),[requests,setRequests]=useState<Row[]>([]),[error,setError]=useState(''),[working,setWorking]=useState(false),[replacement,setReplacement]=useState<Record<string,string>>({}),[preview,setPreview]=useState(false),[queueSummary,setQueueSummary]=useState({taskId,loaded:false,pending:0,confirmation:0})
 const [query,setQuery]=useState(''), [cursor,setCursor]=useState<string>()
 const [page,setPage]=useState<LibraryPage<LibraryItem>>(), [revision,reload]=useState(0)
 const [selected,setSelected]=useWindowDraft<Row[]>(taskId,'composer-materials',[])
 const conversation = useContext(MessageComposer), link = conversation?.link
 const { practice = [], clearPractice, practiceTarget, setPracticeTarget } = useSubmissionWorkspace()
 const offerPrompts = !clarificationId && !guidance && !link
 const [commandOpen, setCommandOpen] = useState(false)
 const command = commandOpen || isAgentCommand(text)
 const { skill, question: prompt, stale } = useAgentDraft(text)
 const importUnknown = useUnknownMaterialWrite(materialWrites, taskId, 'composer')
 const [picking, setPicking] = useState(false)
 const [resolutionUnknown, setResolutionUnknown] = useState(false)
 const materialFocus = materialDrafts[0]
 const passage = materialFocus?.focus.selection
 const multiple = materialDrafts.length > 1
 const passageId = useId()
 const passageList = useRef<HTMLDivElement>(null)
 useLayoutEffect(() => {
   const list = passageList.current
   if (list) list.scrollLeft = list.scrollWidth
 }, [materialDrafts.at(-1)?.key, noteDrafts.at(-1)?.id, practice.at(-1)?.id, selected.at(-1)?.id, clarificationId])
 const continueTask=!practiceTarget&&!practice.length&&!noteDrafts.length&&!passage&&!prompt.trim()&&!link&&!clarificationId&&!guidance
 const usable=!stale && !command && (!!prompt.trim()||continueTask||!!passage||!!noteDrafts.length||!!practice.length||!!practiceTarget)
 const [starting, setStarting] = useState<string>()
 const [stopping, setStopping] = useState(false)
 const submission = useLearningSubmission(taskId, 'composer', {
  isCurrent,
  draft: JSON.stringify([text, modelId, selected.map(({ kind, id }) => [kind, id]), guidance, link ? null : currentMaterial, materialDrafts.map(item => item.focus), noteDrafts, practice, practiceTarget, clarificationId, link, skill]),
  onAccepted: (key, sameDraft) => {
   if (sameDraft) { setText(''); setSelected([]); setGuidance?.(); clearMaterialFocus?.(); clearNote?.(); clearPractice?.(); setPracticeTarget?.(); clearClarification?.(); conversation?.clear(); onAccepted() }
   void Promise.allSettled([loadRequests(), refresh()]).then(() => setStarting(current => current === key ? undefined : current))
  },
  explain: (e) => {
   const { code } = e as { code?: string }
   return code === 'LEARNING_CLARIFICATION_UNAVAILABLE' ? translate("这条澄清已回答或不再等待。可取消关联后另发消息。")
    : code === 'CONVERSATION_REFERENCE_INVALID' ? translate("原消息或其来源已不可用。请取消关联后再发送。")
    : code === 'REQUEST_MATERIAL_UNAVAILABLE' ? translate("所选资料已解绑或不可访问。请重新绑定或取消本次选择。")
    : code === 'REQUEST_MATERIAL_REMOVED' ? translate("所选材料已删除。请取消该材料的绑定后再发送。")
    : code === 'REQUEST_MATERIAL_LIMIT' ? translate("本次资料超过 50 份。请在资料选择中缩小范围。")
    : code === 'SKILL_UNAVAILABLE' || code === 'SKILL_REVISION_CONFLICT' ? translate('技能已变更或不可用，请重新选择后发送。')
    : String(e)
  },
 })
 const unknown = importUnknown || resolutionUnknown || !!submission.pending
 const needsReview = importUnknown || resolutionUnknown || (!!submission.pending && !(submission.busy && submission.pending === starting))
 const queued = requests.find(item => item.state === 'queued')?.request_id
 const running = !!(run || starting || queued || stopping)
 const phase = stopping ? 'stopping' : run ? 'running' : starting ? 'starting' : queued ? 'queued' : 'idle'
 const transition = phase === 'stopping' ? translate('正在停止 Agent…') : phase === 'starting' ? translate('正在启动 Agent…')
   : phase === 'queued' ? translate('请求已排队') : undefined
 const sendDisabled = !active||!modelId||!usable||busy||working||submission.busy||unknown||selected.length>50
 const actionLabel = running ? translate('停止 Agent') : continueTask ? translate('启动 Agent') : translate('发送消息')
 async function stopAgent() {
  if (stopping) return
  setStopping(true); setError('')
  try {
   let runId = run
   if (!runId) {
    const requestId = starting ? (await hostRequest<Row>({ type: 'host.learning.request.abandon', task_id: taskId, expected_epoch: epoch, request_key: starting })).request_id : queued
    if (requestId) {
     const receipt = await hostRequest<Row>({ type: 'request.cancel', task_id: taskId, request_id: requestId })
     if (['queued', 'running', 'waiting'].includes(receipt.run_state)) runId = receipt.run_id
    }
   }
   if (runId) await hostRequest({ type: 'run.cancel', task_id: taskId, run_id: runId })
   if (isCurrent()) await Promise.all([loadRequests(), refresh()])
  } catch (reason) { setError(String(reason)) }
  finally { setStopping(false) }
 }

 const generation=useRef(0),selectionRef=useRef<Row[]>([]),inputComposing=useRef(false)
 selectionRef.current=selected
 useLayoutEffect(()=>{
  const input=composer.current
  if(nativeDraftSizing||!input)return
  const observer=new ResizeObserver(()=>measureDraft(input))
  observer.observe(input)
  return()=>observer.disconnect()
 },[composer])
 useLayoutEffect(()=>{if(!nativeDraftSizing&&composer.current)measureDraft(composer.current)},[text,composer])
 const {pending,confirmation}=queueSummary.taskId===taskId?queueSummary:{pending:0,confirmation:0}
 const loaded=queueSummary.taskId===taskId&&queueSummary.loaded
 useEffect(()=>{onQueueChange({taskId,loaded,pending,confirmation,unknown})},[taskId,loaded,pending,confirmation,unknown,onQueueChange])
 useLayoutEffect(() => {
  onDirty(materialWrite.composer, picking)
  return () => onDirty(materialWrite.composer, false)
 }, [picking])
 async function loadRequests(){const gen=++generation.current;try{const r=await hostRequest<Row>({type:'request.list',task_id:taskId});if(gen===generation.current){setRequests(r.items);setQueueSummary({taskId,loaded:true,pending:r.summary.pending,confirmation:r.summary.confirmation})}}catch(error){if(gen===generation.current)setQueueSummary(old=>({...old,loaded:false}));throw error}}
 async function loadMaterials(before?:number){
  const result=await hostRequest<Row>({type:'material.list',task_id:taskId,...(before?{before}:{})})
  if(!isCurrent())return
  materialWrites.observe(taskId,result.items)
  const completed = new Map<string,string>()
  for (const item of result.items) if (item.resource) completed.set(item.operation_id,item.resource.id)
  if (completed.size) setSelected(previous=>{
   if (!previous.some(entry=>entry.kind==='import' && !entry.resourceId && completed.has(entry.id))) return previous
   const seen = new Set<string>()
   return previous.flatMap(entry=>{
    const resourceId = entry.kind==='resource' ? entry.id : entry.resourceId ?? completed.get(entry.id)
    if (!resourceId) return [entry]
    if (seen.has(resourceId)) return []
    seen.add(resourceId)
    return [entry.kind==='import' ? {...entry,resourceId} : entry]
   })
  })
  setImports(result.items.filter((item:Row)=>!item.removed&&!item.unbound&&!item.resource))
  setImportBefore(result.next_before)
 }
 useEffect(()=>{void Promise.all([loadRequests(),loadMaterials()]).catch(e=>setError(String(e)));const timer=setInterval(()=>{void loadRequests().catch(e=>setError(String(e)))},1000);return()=>{clearInterval(timer);generation.current++}},[taskId])
 useEffect(()=>{if(preview || selectionRef.current.some(item=>item.kind==='import' && !item.resourceId))void loadMaterials().catch(e=>setError(String(e)))},[preview,taskId,revision,materialRevision])
 useEffect(()=>{
  if(!preview)return
  let current=true
  setPage(undefined)
  const timer=setTimeout(()=>{
   void hostRequest<LibraryPage<LibraryItem>>({type:'host.library',action:'list',scope:'task',include_task_resources:true,task_id:taskId,query,limit:20,...(cursor?{cursor}:{})})
    .then(result=>{if(current)setPage(result)},reason=>{
      if(!current)return
      if(cursor && reason.code==='INVALID_CURSOR')setCursor(undefined)
      else setError(String(reason))
    })
  },query ? 180 : 0)
  return()=>{current=false;clearTimeout(timer)}
 },[preview,taskId,query,cursor,revision,materialRevision])
 function closePicker(){setPreview(false);setQuery('');setCursor(undefined);setPage(undefined)}
 function removeSelection(item:Row){setSelected(old=>old.filter(entry=>entry!==item))}
 function option(kind:string,id:string,name:string,detail:string,available=true){
  const entry=selected.find(value=>value.kind===kind&&value.id===id || kind==='resource'&&value.resourceId===id)
  return <label key={id} className="reference-option">
   <input type="checkbox" checked={!!entry} disabled={working||(!entry&&(!available||selected.length>=50))}
    onChange={()=>entry?removeSelection(entry):setSelected(old=>[...old,{kind,id,name}])}/>
   <span title={name}>{name}</span><small>{detail}</small>
  </label>
 }
 async function pick(retryOf?: string, requestId?: string) {
  onDirty(materialWrite.composer, true)
  setPicking(true); setWorking(true); setError('')
  try {
   const result = await materialWrites.start<MaterialImportFact & { display_name: string }>('composer', { type: 'material.pick', task_id: taskId, ...(retryOf ? { retry_of: retryOf } : {}) })
   if (result.cancelled) return
   if (retryOf) setReplacement(old => ({ ...old, [`${requestId}:${retryOf}`]: result.items[0]!.operation_id }))
   else {
    setSelected(old => [...old, ...result.items.map((item: Row) => ({ kind: 'import', id: item.operation_id, name: item.display_name }))])
    if (selectionRef.current.length + result.items.length > 50) setError(translate("已保留全部选择，但每次请求最多50项；请取消多余绑定后发送。导入结果可在材料页查询。"))
   }
  } catch (error) {
   setError(String(error))
   return
  } finally { setWorking(false); setPicking(false) }
  reload(value=>value+1)
 }
 async function submit() {
  if (inputComposing.current || !active || working || busy || unknown || submission.busy || selectionRef.current.length > 50 || !usable || !modelId) return
  const key = crypto.randomUUID()
  const selection = clarificationId ? [] : selectionRef.current
  const passages = materialDrafts.flatMap(({focus}) => focus.selection ? [{...focus, selection:focus.selection}] : [])
  const notes = noteDrafts.map(({ passage: source, ...note }) => source ? { ...note, passage_index: passages.push(source) } : note)
  const focus = passages.length > 1 ? { ...passages[0]!, additional_selections: passages.slice(1) } : passages[0] ?? materialFocus?.focus
  const question = practiceTarget === 'cards' ? [translate('请根据引用内容或当前学习主题，制作正面提问、背面解答的闪卡，加入当前任务的卡片库。'), prompt].filter(Boolean).join('\n')
    : practiceTarget === 'quiz' ? [translate('请根据当前任务的练习记录和引用内容，针对薄弱点生成一组可直接作答的小测验。没有记录时根据当前讲义或学习目标出题。'), prompt].filter(Boolean).join('\n')
    : practice.length && !prompt.trim() ? translate('请结合引用的练习讲解思路，分析我的作答。未作答的题只给提示。') : notes.length && !prompt.trim() ? translate('请帮我检查笔记里的理解，解答疑问并指出遗漏。') : passage && !prompt.trim() ? multiple ? translate('请结合这些讲义选段进行解释。') : translate('请解释这段讲义。') : prompt
  const payload: Submission = { type: 'request.submit', task_id: taskId, request_key: key, expected_epoch: epoch, text: continueTask ? '' : question, model_config_id: modelId,
   ...(thread ? { expected_thread: thread } : {}),
   resource_ids: selection.filter(x => x.kind === 'resource').map(x => x.id), import_ids: selection.filter(x => x.kind === 'import').map(x => x.id),
   ...(guidance && !clarificationId ? { learning_guidance: guidance } : {}),
   ...(link?.kind === 'quote' ? { conversation_reference_id: link.id } : {}),
   ...(link?.kind === 'edit' ? { reply_intent: { kind: 'edit_resend' as const, parent_message_id: link.id, base_version_id: link.id } } : {}),
   learning_workspace: link ? { delivery: 'sidebar' } : clarificationId ? { delivery: 'material', clarification_id: clarificationId } : { delivery: 'material', stream_reply: true,
    ...(continueTask ? { continue_task: true } : {}),
    ...(practiceTarget === 'quiz' ? { generate_quiz: true } : practiceTarget === 'cards' ? { generate_flashcards: true } : {}),
    ...(notes.length ? { notes } : {}),
    ...(practice.length ? { practice } : {}),
    ...(currentMaterial ? { current_material: currentMaterial } : {}), ...(focus ? { focus } : {}) } }
  setError('')
  if (skill?.item && payload.learning_workspace) payload.learning_workspace.skill_refs = [{ id: skill.item.id, revision: skill.item.revision }]
  setStarting(key)
  if (!await submission.submit(payload)) setStarting(current => current === key ? undefined : current)
 }
 const draftLocked = working
 async function resolve(row:Row, partial:boolean){
  setWorking(true);setError('')
  const prefix = `${row.request_id}:`
  const replacements = partial ? [] : row.materials.flatMap((item:Row) => {
   const next = replacement[prefix + item.operation_id]
   return item.state === 'failed' && next ? [{operation_id:item.operation_id,new_operation_id:next}] : []
  })
  try {
   await hostRequest({type:'request.resolve',task_id:taskId,request_id:row.request_id,model_config_id:modelId,use_successful:partial,replacements,confirm:true})
   setReplacement(old=>Object.fromEntries(Object.entries(old).filter(([key])=>!key.startsWith(prefix))))
   await loadRequests();await refresh()
  } catch(reason){setError(String(reason));if(/UNKNOWN_RESULT|CONNECTION_LOST|OFFLINE/.test(String(reason)))setResolutionUnknown(true)}finally{setWorking(false)}
 }
 const [pinnedRequest, setPinnedRequest] = useState<Row | null>(null)
 useEffect(() => {
  if (!recoveryId) { setPinnedRequest(null); return }
  let disposed = false
  const load = () => void hostRequest<Row>({ type: 'request.status', task_id: taskId, request_id: recoveryId })
   .then(value => { if (!disposed) setPinnedRequest(value) }, reason => { if (!disposed) setError(String(reason)) })
  load(); const timer = setInterval(load, 1000)
  return () => { disposed = true; clearInterval(timer) }
 }, [taskId, recoveryId])
 const row = pinnedRequest?.request_id === recoveryId ? pinnedRequest : null
 const pendingRequest = requests.find(item=>item.state==='confirmation_required') ?? requests.find(item=>item.state==='queued')
 return <>
 {pendingRequest && <button className="conversation-reference" onClick={()=>onRecovery(pendingRequest.request_id)}>{pendingRequest.state==='confirmation_required' ? translate('请求需要确认') : translate('等待执行')} · {pendingRequest.text}</button>}
 {recoveryId && <AgentDialog icon={<WorkspaceIcon name="refresh" />} title={translate('请求需要确认')} close={()=>onRecovery()}>
 {error&&<p role="alert">{error}</p>}
 {!row ? <p>{translate('正在核对原请求…')}</p> : <article className="request-recovery">
 <header className="request-summary">
   <strong data-state={row.run_state ?? row.state}>{row.run_state ? requestStateLabel(row.run_state) : labels()[row.state]}</strong>
   <time dateTime={row.created_at}>{formatTime(row.created_at)}</time>
 </header>
 <p className="request-prompt">{row.text}{row.text_truncated?translate('（摘要截断）'):''}</p>
 <small className="mono">{translate('原请求')} {row.request_id}{row.run_state && ` · ${labels()[row.state]}`}</small>
 {row.code&&<p>{row.code}</p>}
 <ul>{row.materials.map((item:Row,index:number)=><li key={index}>{item.display_name??item.id} · {item.state}{item.code?' · '+item.code:''}
  {row.state==='confirmation_required' && item.state==='failed' && item.retryable && item.operation_id && <>
   <button disabled={working||unknown||!active} onClick={()=>void pick(item.operation_id,row.request_id)}>{translate('重新选择此失败项来源')}</button>
   {replacement[`${row.request_id}:${item.operation_id}`] && <span>{translate('· 已选择新重试操作')}</span>}
  </>}
 </li>)}</ul>
 <div className="inline-actions">
 {['queued','confirmation_required'].includes(row.state)&&<button disabled={working} onClick={async()=>{try{await hostRequest({type:'request.cancel',task_id:taskId,request_id:row.request_id});await loadRequests()}catch(e){setError(String(e))}}}>{translate('取消未启动请求')}</button>}
 {row.state==='confirmation_required'&&<>
  <button disabled={!modelId||working||unknown||!active} onClick={()=>void resolve(row,true)}>{translate('仅用成功材料继续')}</button>
  <button disabled={!modelId||working||unknown||!active||row.materials.some((item:Row)=>item.state==='failed'&&!replacement[`${row.request_id}:${item.operation_id}`])} onClick={()=>void resolve(row,false)}>{translate('使用全部材料继续')}</button>
 </>}</div></article>}</AgentDialog>}
 <form hidden={hidden} className="composer learning-composer-form" data-phase={phase} onSubmit={e=>{e.preventDefault();void submit()}}>
 {transition && !needsReview && <small role="status" className="composer-transition">{transition}</small>}
 {link && <div className="composer-materials message-link"><span title={link.preview}>{link.kind === 'edit' ? translate("编辑后重发") : translate("引用")}：{link.preview}</span><button type="button" disabled={draftLocked} onClick={conversation?.clear}>{translate("取消关联")}</button></div>}
 {!clarificationId && setGuidance && guidance && <div className="composer-materials learning-composer">
  {guidance.kind === 'new' ? <><label>{guidance.source ? translate("材料选区") : guidance.question ? translate("当前练习") : translate("新学习问题")} <select value={guidance.mode} onChange={event => setGuidance({...guidance,mode:event.target.value as HelpMode})}>
   <option value="explain">{translate("解释")}</option><option value="direct">{translate("直接回答")}</option><option value="example">{translate("示范")}</option><option value="hint">{translate("只给提示")}</option></select></label><button type="button" onClick={() => setGuidance()}>{translate("取消绑定")}</button></>
   : <><label>{translate("沿用当前题目")} <select value={guidance.mode ?? ''} onChange={event => setGuidance({...guidance,mode:(event.target.value || undefined) as HelpMode | undefined})}>
     <option value="">{translate("沿用原约定")}</option><option value="explain">{translate("解释")}</option><option value="direct">{translate("直接回答")}</option><option value="example">{translate("示范")}</option><option value="hint">{translate("只给提示")}</option></select></label><button type="button" onClick={() => setGuidance()}>{translate("取消绑定")}</button></>}
 </div>}
 {(practiceTarget || passage || practice.length > 0 || noteDrafts.length > 0 || (!clarificationId && selected.length>0)) && <PassageList ref={passageList}>
   {practiceTarget && <div className="composer-materials passage-reference">
     <span className="passage-chip"><WorkspaceIcon name="sparkle"/><span>{practiceTarget === 'cards' ? translate('Agent 制卡') : translate('Agent 出题')}</span></span>
     <button type="button" aria-label={translate('取消关联')} disabled={draftLocked} onClick={() => setPracticeTarget?.()}>×</button>
   </div>}
   {practice.map(item => <div key={`${item.kind}:${item.id}`} className="composer-materials passage-reference" role="group" aria-label={translate('练习引用')}>
     <span className="passage-chip" title={item.question}><WorkspaceIcon name="help"/><span>{item.question}</span></span>
     <button type="button" aria-label={translate('取消关联')} disabled={draftLocked} onClick={() => clearPractice?.(item)}>×</button>
   </div>)}
   {noteDrafts.map(item => <div key={item.id} className="composer-materials passage-reference" role="group" aria-label={translate('笔记引用')}>
     <span className="passage-chip" title={item.text}><WorkspaceIcon name="edit"/><span>{item.text}</span></span>
     <button type="button" aria-label={translate('取消关联')} disabled={draftLocked} onClick={() => clearNote?.(item.id)}>×</button>
   </div>)}
   {!clarificationId && selected.map(item=><div key={item.kind+item.id} className="composer-materials passage-reference">
     <button type="button" className="passage-chip" title={item.name} onClick={()=>setPreview(true)}><WorkspaceIcon name="doc"/><span>{item.name}</span></button>
     <button type="button" aria-label={translate('取消绑定 ')+item.name} disabled={draftLocked} onClick={()=>removeSelection(item)}>×</button>
   </div>)}
   {passage && materialDrafts.map((item,index) => <div key={item.key} className="composer-materials passage-reference" role="group" aria-label={multiple ? translate('讲义选段 {0}', index + 1) : translate('讲义选段')}>
     <button type="button" className="passage-chip" popoverTarget={`${passageId}-${index}`} title={item.label} onClick={() => {
       const list = passageList.current
       if (list) {
         const bounds = list.getBoundingClientRect()
         list.style.setProperty('--preview-left', `${bounds.left}px`)
         list.style.setProperty('--preview-bottom', `${window.innerHeight - bounds.top + 6}px`)
         list.style.setProperty('--preview-width', `${bounds.width}px`)
       }
     }}><strong>{multiple ? index + 1 : item.label}</strong><span>{item.quote}</span></button>
     <div id={`${passageId}-${index}`} popover="auto" className="passage-preview"><strong>{item.label}</strong>{item.quote}</div>
     <button type="button" aria-label={translate('取消关联')} disabled={draftLocked} onClick={() => clearMaterialFocus?.(item)}>×</button>
   </div>)}
 </PassageList>}
 {!passage && materialFocus && <div className="composer-materials"><span>{translate("追问：")}{materialFocus.label}</span><button type="button" disabled={draftLocked} onClick={() => clearMaterialFocus?.()}>{translate("取消关联")}</button></div>}
 {clarificationId && <div className="composer-materials"><span>{translate("正在回答选中的澄清")}</span><button type="button" disabled={draftLocked} onClick={clearClarification}>{translate("取消关联")}</button></div>}
 <div className="composer-input" onClick={event => { if (event.target === event.currentTarget) composer.current?.focus() }}>
 {offerPrompts && <StudyPrompts text={text} starter={!hidden && loaded && requests.length === 0 && !materialFocus && !run}
  disabled={!active || busy || draftLocked || unknown} change={value => { setText(value); composer.current?.focus() }} />}

 <label className="visually-hidden" htmlFor="message">{translate("想从哪里开始？")}</label><AgentInput ref={composer} id="message" rows={1} value={text} change={setText} onCommandChange={setCommandOpen} attach={clarificationId ? undefined : () => setPreview(true)} placeholder={translate('向 Agent 提问，Enter 发送，/ 调出命令')} disabled={!active||busy||draftLocked} onCompositionStart={()=>{inputComposing.current=true}} onCompositionEnd={()=>{inputComposing.current=false}} onKeyDown={event => {
   if (event.defaultPrevented || inputComposing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
   if (event.key === 'Enter' && !event.shiftKey && !event.altKey) { event.preventDefault(); if (!event.repeat && (text.trim() || passage)) void submit() }
 }}/><div className="composer-input-actions">
 {children}
 {running && clarificationId && <button className="agent-launch" type="submit" disabled={sendDisabled || stopping || !!starting} aria-label={translate('发送消息')} title={translate('发送消息')}>
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20V4m-7 7 7-7 7 7" /></svg>
 </button>}
 <button className="primary agent-launch" type={running ? 'button' : 'submit'} aria-label={actionLabel} title={transition ?? actionLabel}
  data-stop={running} aria-busy={stopping} aria-description={transition}
  disabled={running ? stopping : sendDisabled}
  onClick={running ? event => { event.preventDefault(); void stopAgent() } : undefined}>
  <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
   {running ? <rect x="5" y="5" width="14" height="14" rx="3" /> : <path d="M6 5.6a1.6 1.6 0 0 1 2.4-1.4l11 6.4a1.6 1.6 0 0 1 0 2.8l-11 6.4A1.6 1.6 0 0 1 6 18.4Z" />}
  </svg>
 </button></div></div>{(needsReview||error||submission.notice)&&<div className="composer-feedback">
 {needsReview&&<div role="alert">{translate("提交结果待核对。输入和材料已保留。")}
 <SubmissionRecovery submission={submission} disabled={working || busy} retryDisabled={!active} />
 {(importUnknown || resolutionUnknown) && !submission.pending && <button type="button" onClick={()=>{void materialWrites.check(taskId,'composer');setResolutionUnknown(false)}}>{translate('已核对原结果')}</button>}</div>}
 {submission.notice&&<p role="status">{submission.notice}</p>}{error&&<p role="alert">{error}</p>}</div>}</form>
 {preview&&<AgentDialog title={translate('本次请求材料')} close={closePicker}>
  {error&&<p role="alert">{error}</p>}
  <div className="reference-tools">
   <input type="search" value={query} aria-label={translate('搜索资料')} placeholder={translate('搜索资料名称或正文…')} onChange={event=>{setQuery(event.target.value);setCursor(undefined)}}/>
   <button type="button" aria-label={translate('刷新可选材料')} title={translate('刷新可选材料')} disabled={working} onClick={()=>{setError('');reload(value=>value+1)}}><WorkspaceIcon name="refresh"/></button>
  </div>
  {selected.length>0 && <ul className="reference-selection">{selected.map(item=><li key={item.kind+item.id}>
   <span title={item.name}>{item.name}</span><button type="button" disabled={draftLocked} aria-label={translate('取消绑定此材料')} onClick={()=>removeSelection(item)}>×</button>
  </li>)}</ul>}
  <div className="reference-options" aria-busy={!page}>
   {page?.items.map(item=>option('resource',item.id,item.title,item.accessible?`${item.size} ${translate('字节')}`:translate('原件不可访问'),item.accessible))}
   {page && (cursor || page.next_cursor) && <div className="inline-actions">
    <button disabled={!cursor} onClick={()=>setCursor(page.previous_cursor??undefined)}>{translate('上一页')}</button>
    <button disabled={!page.next_cursor} onClick={()=>setCursor(page.next_cursor??undefined)}>{translate('下一页')}</button>
   </div>}
   {!query && imports.map(item=>option('import',item.operation_id,item.display_name,item.state))}
   {!query && importBefore && <button type="button" onClick={()=>void loadMaterials(importBefore).catch(reason=>setError(String(reason)))}>{translate('更早导入')}</button>}
   {page && !page.total && (query || !imports.length) && <p>{translate('没有匹配的资料')}</p>}
  </div>
  <div className="agent-dialog-actions">
   <button type="button" aria-label={translate('选择新文件并绑定请求')} disabled={!active||working||unknown||busy||selected.length>=50} onClick={()=>void pick()}>{translate('选择文件导入')}</button>
   <button type="button" className="primary" onClick={closePicker}>{translate('完成选择')}</button>
  </div>
 </AgentDialog>}
 </>
}
