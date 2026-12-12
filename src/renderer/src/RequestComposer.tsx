import {useEffect,useLayoutEffect,useRef,useState,type RefObject} from 'react'
import { useLearningSubmission } from './use-learning-submission'
import { useWindowDraft } from './use-window-draft'
import { SubmissionRecovery } from './SubmissionRecovery'
import {hostRequest} from './ModelSettings'
import {AgentDialog,DialogFocus} from './Dialog'
import {shortcutLabel} from './desktop-platform'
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

const labels:Record<string,string>={queued:'等待材料／排队',confirmation_required:'需要本人确认',started:'已启动',cancelled:'已取消',rejected:'已拒绝'}
const deliveryLabels:Record<string,string>={open:'待交付',complete:'已完整交付',incomplete:'交付不完整'}
export function RequestComposer({taskId,hidden,epoch,isCurrent,active,text,setText,modelId,busy,run,composer,onDirty,materialWrites,refresh,queueOpen,queueTarget,setQueueOpen,onQueueChange,guidance,setGuidance,onAccepted,currentMaterial,materialFocus,clearMaterialFocus,materialRevision,clarificationId,clearClarification}:{taskId:string;hidden?:boolean;epoch:string;isCurrent():boolean;active:boolean;text:string;setText:(value:string)=>void;modelId:string;busy:boolean;run:boolean;composer:RefObject<HTMLTextAreaElement|null>;onDirty:(id:string,value:boolean)=>void;materialWrites:MaterialWrites;refresh:()=>Promise<void>;queueOpen:boolean;queueTarget?:{id:string};setQueueOpen:(open:boolean)=>void;onQueueChange:(state:RequestQueueState)=>void;onAccepted():void;currentMaterial?:LearningFragmentRef;materialRevision?:string;clarificationId?:string;clearClarification?():void;materialFocus?: { focus: LearningMaterialFocus; label: string };clearMaterialFocus?():void;guidance?:GuidanceSelection;setGuidance?:(value?:GuidanceSelection)=>void}){
 const [resources,setResources]=useState<Row[]>([]),[imports,setImports]=useState<Row[]>([]),[resourceCursor,setResourceCursor]=useState<string|null>(null),[importBefore,setImportBefore]=useState<number|null>(null),[requests,setRequests]=useState<Row[]>([]),[requestBefore,setRequestBefore]=useState<number|null>(null),[error,setError]=useState(''),[working,setWorking]=useState(false),[choice,setChoice]=useState<Row|null>(null),[replacement,setReplacement]=useState<Record<string,string>>({}),[preview,setPreview]=useState(false),[queueSummary,setQueueSummary]=useState({taskId,loaded:false,pending:0,confirmation:0})
 const [selected,setSelected]=useWindowDraft<Row[]>(taskId,'composer-materials',[])
 const importUnknown = useUnknownMaterialWrite(materialWrites, taskId, 'composer')
 const [picking, setPicking] = useState(false)
 const [resolutionUnknown, setResolutionUnknown] = useState(false)
 const [libraryHasMaterials,setLibraryHasMaterials]=useState(false)
 const focusedScope=!!(guidance?.kind==='new'&&(guidance.source||guidance.question))
 const canStartFromMaterials=!clarificationId&&!guidance&&!focusedScope&&(selected.length>0||libraryHasMaterials)
 const fromMaterials=!text.trim()&&canStartFromMaterials
 const usable=!!text.trim()||fromMaterials
 const submission = useLearningSubmission(taskId, 'composer', {
  isCurrent,
  draft: JSON.stringify([text, modelId, selected.map(({ kind, id }) => [kind, id]), guidance, currentMaterial, materialFocus?.focus, clarificationId]),
  onAccepted: (_key, sameDraft) => {
   if (sameDraft) { setText(''); setSelected([]); setGuidance?.(); clearMaterialFocus?.(); clearClarification?.(); onAccepted() }
   void Promise.all([loadRequests(), refresh()]).catch(() => {})
  },
  explain: (e) => {
   const { code } = e as { code?: string }
   return code === 'LEARNING_CLARIFICATION_UNAVAILABLE' ? '这条澄清已回答或不再等待。可取消关联后另发消息。'
    : code === 'REQUEST_MATERIAL_REMOVED' ? '所选材料已删除。请取消该材料的绑定后再发送。'
    : code === 'REQUEST_MATERIAL_LIMIT' ? '本次资料超过 50 份。请在资料选择中缩小范围。'
    : code === 'INVALID_INPUT' && fromMaterials ? '当前没有可用资料。请重新选择资料或输入学习目标。' : String(e)
  },
 })
 const unknown = importUnknown || resolutionUnknown || !!submission.pending

 useEffect(()=>{
  let stale=false
  async function checkLibrary(){
   let before:number|undefined
   do{
    const page=await hostRequest<Row>({type:'material.list',task_id:taskId,...(before?{before}:{})})
    if(stale)return
    materialWrites.observe(taskId, page.items)
    if(page.items.some((item:Row)=>!item.removed&&item.state==='success')){setLibraryHasMaterials(true);return}
    before=page.next_before??undefined
   }while(before!==undefined)
   setLibraryHasMaterials(false)
  }
  void checkLibrary().catch(()=>{if(!stale)setLibraryHasMaterials(false)})
  return()=>{stale=true}
 },[materialRevision,taskId])
 const requestPage=useRef<number|null>(null),generation=useRef(0),selectionRef=useRef<Row[]>([]),inputComposing=useRef(false)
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
 async function loadRequests(older=false){const gen=++generation.current;if(older)requestPage.current=requestBefore;try{const r=await hostRequest<Row>({type:'request.list',task_id:taskId,...(requestPage.current?{before:requestPage.current}:{})});if(gen===generation.current){setRequests(r.items);setRequestBefore(r.next_before);setQueueSummary({taskId,loaded:true,pending:r.summary.pending,confirmation:r.summary.confirmation})}}catch(error){if(gen===generation.current)setQueueSummary(old=>({...old,loaded:false}));throw error}}
 async function loadMaterials(cursor?:string,before?:number){const [r,i]=await Promise.all([hostRequest<Row>({type:'task.query',task_id:taskId,query:{type:'list',input:{kind:'resource',limit:20,...(cursor?{cursor}:{})}}}),hostRequest<Row>({type:'material.list',task_id:taskId,...(before?{before}:{})})]);if(!isCurrent())return;materialWrites.observe(taskId,i.items);setResources(r.items);setResourceCursor(r.next_cursor);setImports(i.items.filter((item:Row)=>!item.removed));setImportBefore(i.next_before)}
 useEffect(()=>{void Promise.all([loadRequests(),loadMaterials()]).catch(e=>setError(String(e)));const timer=setInterval(()=>{void loadRequests().catch(e=>setError(String(e)))},1000);return()=>{clearInterval(timer);generation.current++}},[taskId])
 useEffect(()=>{if(preview)void loadMaterials().catch(e=>setError(String(e)))},[preview,taskId])
 const toggle=(kind:string,item:Row)=>{const id=kind==='resource'?item.id:item.operation_id;setSelected(old=>old.some(x=>x.kind===kind&&x.id===id)?old.filter(x=>x.kind!==kind||x.id!==id):[...old,{kind,id,name:item.display_name}])}
 async function pick(retryOf?: string) {
  onDirty(materialWrite.composer, true)
  setPicking(true); setWorking(true); setError('')
  try {
   const result = await materialWrites.start<MaterialImportFact & { display_name: string }>('composer', { type: 'material.pick', task_id: taskId, ...(retryOf ? { retry_of: retryOf } : {}) })
   if (result.cancelled) return
   if (retryOf) setReplacement(old => ({ ...old, [retryOf]: result.items[0]!.operation_id }))
   else {
    setSelected(old => [...old, ...result.items.map((item: Row) => ({ kind: 'import', id: item.operation_id, name: item.display_name }))])
    if (selectionRef.current.length + result.items.length > 50) setError('已保留全部选择，但每次请求最多50项；请取消多余绑定后发送。导入结果可在材料页查询。')
   }
  } catch (error) {
   setError(String(error))
   return
  } finally { setWorking(false); setPicking(false) }
  await loadMaterials().catch(error => setError(String(error)))
 }
 async function submit() {
  if (inputComposing.current || !active || working || busy || unknown || submission.busy || selectionRef.current.length > 50 || !usable || !modelId) return
  const key = crypto.randomUUID()
  const selection = clarificationId ? [] : selectionRef.current
  const payload: Submission = { type: 'request.submit', task_id: taskId, request_key: key, expected_epoch: epoch, text, model_config_id: modelId,
   resource_ids: selection.filter(x => x.kind === 'resource').map(x => x.id), import_ids: selection.filter(x => x.kind === 'import').map(x => x.id),
   ...(guidance && !clarificationId ? { learning_guidance: guidance } : {}),
   learning_workspace: clarificationId ? { delivery: 'material', clarification_id: clarificationId } : { delivery: 'material',
    ...(currentMaterial ? { current_material: currentMaterial } : {}), ...(materialFocus ? { focus: materialFocus.focus } : {}) } }
  setError('')
  await submission.submit(payload)
 }
 const draftLocked = working
 async function resolve(){if(!choice)return;setWorking(true);setError('');try{await hostRequest({type:'request.resolve',task_id:taskId,request_id:choice.row.request_id,model_config_id:modelId,use_successful:choice.partial,replacements:Object.entries(replacement).map(([operation_id,new_operation_id])=>({operation_id,new_operation_id})),confirm:true});setChoice(null);setReplacement({});await loadRequests();await refresh()}catch(e){setError(String(e));if(/UNKNOWN_RESULT|CONNECTION_LOST|OFFLINE/.test(String(e)))setResolutionUnknown(true);setChoice(null)}finally{setWorking(false)}}
 const [pinnedRequest, setPinnedRequest] = useState<Row | null>(null)
 const isTargeted = !!queueTarget
 useEffect(() => {
  if (!queueTarget || !queueOpen) return
  let disposed = false
  const load = () => void hostRequest<Row>({ type: 'request.status', task_id: taskId, request_id: queueTarget.id })
   .then(value => { if (!disposed) setPinnedRequest(value.engine === 'harness' ? value : null) }, () => { if (!disposed) setPinnedRequest(null) })
  load(); const timer = setInterval(load, 1000)
  return () => { disposed = true; clearInterval(timer) }
 }, [taskId, queueTarget, queueOpen])
 const displayed = isTargeted ? pinnedRequest && pinnedRequest.request_id === queueTarget?.id ? [pinnedRequest] : [] : requests
 return <>
 {queueOpen&&<AgentDialog title="请求队列" close={()=>setQueueOpen(false)}><section className={'inspector request-queue'+(!requests.length?' request-queue-empty':'')} aria-label="请求队列"><header className="section-heading"><h3>{displayed.length?'请求与原结果':isTargeted?'正在核对原请求…':'暂无请求记录'}</h3>{!isTargeted&&<button onClick={()=>{requestPage.current=null;void loadRequests().catch(e=>setError(String(e)))}}>查询原请求列表</button>}</header>{error&&<p role="alert">{error}</p>}{displayed.map(row=><article key={row.request_id}>
 <b>{labels[row.state]}{row.run_state?' · '+(row.delivery_state?'执行：':'')+row.run_state:''}</b>
 {deliveryLabels[row.delivery_state]&&<p>交付：{deliveryLabels[row.delivery_state]}</p>}
 {row.missing_requirement_ids?.length>0&&<p>未交付要求：{row.missing_requirement_ids.join('、')}</p>}
 <p>{row.text}{row.text_truncated?'（摘要截断）':''}</p><small className="mono">原请求 {row.request_id}</small>{row.code&&<p>{row.code}</p>}<ul>{row.materials.map((m:Row,index:number)=><li key={index}>{m.display_name??m.id} · {m.state}{m.code?' · '+m.code:''}</li>)}</ul><button onClick={async()=>{try{const current=await hostRequest<Row>({type:'request.status',task_id:taskId,request_id:row.request_id});if(isTargeted)setPinnedRequest(current);else setRequests(old=>old.map(r=>r.request_id===current.request_id?current:r))}catch(e){setError(String(e))}}}>查询此原请求</button>{['queued','confirmation_required'].includes(row.state)&&<button disabled={working} onClick={async()=>{try{await hostRequest({type:'request.cancel',task_id:taskId,request_id:row.request_id});await loadRequests()}catch(e){setError(String(e))}}}>取消未启动请求</button>}{row.state==='confirmation_required'&&<><button disabled={!modelId||working||unknown||!active} onClick={()=>{setReplacement({});setChoice({row,partial:true})}}>仅用成功材料继续</button><button disabled={!modelId||working||unknown||!active} onClick={()=>{setReplacement({});setChoice({row,partial:false})}}>补齐或重新确认后继续</button></>}</article>)}{!isTargeted&&requestBefore!==null&&<button onClick={()=>void loadRequests(true).catch(e=>setError(String(e)))}>更早请求</button>}</section></AgentDialog>}
 <form hidden={hidden} className="composer learning-composer-form" onSubmit={e=>{e.preventDefault();void submit()}}>
 {!clarificationId && setGuidance && guidance && <div className="composer-materials learning-composer">
  {guidance.kind === 'new' ? <><label>{guidance.source ? '材料选区' : guidance.question ? '当前练习' : '新学习问题'} <select value={guidance.mode} onChange={event => setGuidance({...guidance,mode:event.target.value as HelpMode})}>
   <option value="explain">解释</option><option value="direct">直接回答</option><option value="example">示范</option><option value="hint">只给提示</option></select></label><button type="button" onClick={() => setGuidance()}>取消绑定</button></>
   : <><label>沿用当前题目 <select value={guidance.mode ?? ''} onChange={event => setGuidance({...guidance,mode:(event.target.value || undefined) as HelpMode | undefined})}>
     <option value="">沿用原约定</option><option value="explain">解释</option><option value="direct">直接回答</option><option value="example">示范</option><option value="hint">只给提示</option></select></label><button type="button" onClick={() => setGuidance()}>取消绑定</button></>}
 </div>}
 {materialFocus && <div className="composer-materials"><span>追问：{materialFocus.label}</span><button type="button" disabled={draftLocked} onClick={clearMaterialFocus}>取消关联</button></div>}
 {clarificationId && <div className="composer-materials"><span>正在回答选中的澄清</span><button type="button" disabled={draftLocked} onClick={clearClarification}>取消关联</button></div>}
 {!clarificationId&&selected.length>0&&<div className="composer-materials"><span title={selected.length===1?selected[0]!.name:undefined}>{selected.length===1?selected[0]!.name:`已选 ${selected.length} 份材料`}</span>{selected.length===1?<button type="button" aria-label={'取消绑定 '+selected[0]!.name} disabled={draftLocked} onClick={()=>setSelected([])}>×</button>:<button type="button" disabled={draftLocked} onClick={()=>setPreview(true)}>管理</button>}</div>}
 <div className="composer-input">

 <label className="visually-hidden" htmlFor="message">想从哪里开始？</label><textarea ref={composer} id="message" rows={2} value={text} onChange={e=>setText(e.target.value)} placeholder="输入问题或说说你卡在哪里…" disabled={!active||busy||draftLocked} onCompositionStart={()=>{inputComposing.current=true}} onCompositionEnd={()=>{inputComposing.current=false}} onKeyDown={e=>{if(inputComposing.current||e.nativeEvent.isComposing||e.nativeEvent.keyCode===229)return;if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){e.preventDefault();void submit()}}}/><div className="composer-input-actions"><button type="button" className="agent-icon" aria-label={selected.length?'本次请求材料（'+selected.length+'/50）':'导入或选择学习资料'} title="选择本次请求的资料" disabled={!active||draftLocked||busy||!!clarificationId} onClick={()=>setPreview(true)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 12 5-5a3 3 0 0 1 4 4l-7 7a5 5 0 0 1-7-7l8-8" /></svg></button>
 {!clarificationId && !guidance && setGuidance && <button type="button" className="agent-icon composer-guidance" disabled={!active||busy||draftLocked} onClick={() => setGuidance({kind:'new',mode:'explain'})}>开始辅导</button>}
 <small className="composer-key-hint">{shortcutLabel('Enter')} 发送</small><button className="primary" aria-label={fromMaterials?'从资料开始':'发送消息'} disabled={!active||!modelId||!usable||busy||working||submission.busy||unknown||selected.length>50}><span className="composer-send-label">{working||submission.busy?'提交…':clarificationId?'回答':fromMaterials?'从资料开始':run?'排队':'发送'}</span><span aria-hidden="true"> ↑</span></button></div></div>{(unknown||error||submission.notice)&&<div className="composer-feedback">
 {unknown&&<div role="alert">提交结果待核对。输入和材料已保留。<button type="button" onClick={()=>setQueueOpen(true)}>查看原请求列表</button>
 <SubmissionRecovery submission={submission} disabled={working || busy} retryDisabled={!active} />
 {(importUnknown || resolutionUnknown) && !submission.pending && <button type="button" onClick={()=>setChoice({unlock:true})}>已核对原结果</button>}</div>}
 {submission.notice&&<p role="status">{submission.notice}</p>}{error&&<p role="alert">{error}</p>}</div>}</form>
 {preview&&<AgentDialog title="本次请求材料" close={()=>setPreview(false)}>{error&&<p role="alert">{error}</p>}<button type="button" disabled={!active||working||unknown||busy||selected.length>=50} onClick={()=>void pick()}>选择新文件并绑定请求</button><button type="button" disabled={working} onClick={()=>void loadMaterials().catch(e=>setError(String(e)))}>刷新可选材料</button><p>可以先发送，Agent 会看到所选资料的导入状态。</p><h4>已有正式资源</h4>{resources.map(r=><label key={r.id}><input type="checkbox" checked={selected.some(x=>x.kind==='resource'&&x.id===r.id)} onChange={()=>toggle('resource',r)} disabled={draftLocked||(!selected.some(x=>x.kind==='resource'&&x.id===r.id)&&selected.length>=50)}/>{r.display_name} · {r.byte_length} 字节</label>)}{resourceCursor&&<button type="button" onClick={()=>void loadMaterials(resourceCursor).catch(e=>setError(String(e)))}>下一页资源</button>}<h4>导入操作（含等待／失败项）</h4>{imports.map(i=><label key={i.operation_id}><input type="checkbox" checked={selected.some(x=>x.kind==='import'&&x.id===i.operation_id)} onChange={()=>toggle('import',i)} disabled={draftLocked||(!selected.some(x=>x.kind==='import'&&x.id===i.operation_id)&&selected.length>=50)}/>{i.display_name} · {i.state}</label>)}{importBefore&&<button type="button" onClick={()=>void loadMaterials(undefined,importBefore).catch(e=>setError(String(e)))}>更早导入</button>}<ul>{selected.map(x=><li key={x.kind+x.id}>{x.name}<button type="button" disabled={draftLocked} onClick={()=>setSelected(old=>old.filter(v=>v!==x))}>取消绑定此材料</button></li>)}</ul><div className="agent-dialog-actions"><button type="button" onClick={()=>setPreview(false)}>完成选择</button></div></AgentDialog>}
 {choice&&<DialogFocus><div className="overlay"><section className="modal" role="dialog" aria-modal="true" aria-label={choice.unlock?'确认已查询原结果':'确认请求材料范围'}><h2>{choice.unlock?'解除发送暂停？':'确认请求材料范围'}</h2>{choice.unlock?<p>{importUnknown ? '将查询原材料批次。确认写入结束后才会解除暂停。' : '确认已核对原请求后可继续。此操作不会重新发送。'}</p>:<><p>模型：{modelId}。{choice.partial?'明确放弃本请求失败或取消的附件，仅使用成功材料；若没有成功材料，将只发送文本。':'保留完整范围；失败项需选择其明确重试来源，已成功材料不重导。'}配置变化按当前选择重新确认，仍不自动解析。</p><pre>{choice.row.text}{choice.row.text_truncated?"（此处仅前500字摘要，完整原文保留在原请求；不会以摘要替代发送）":""}</pre><ul>{choice.row.materials.map((m:Row,index:number)=><li key={index}>{m.display_name??m.id} · {m.state}{!choice.partial&&m.state==='failed'&&m.retryable&&m.operation_id&&<button disabled={working} onClick={()=>void pick(m.operation_id)}>重新选择此失败项来源</button>}{m.state==='failed'&&!m.retryable&&<span> · 已取消项不自动重试，请仅用成功项继续或取消原请求后另发新请求</span>}{replacement[m.operation_id]&&<span> · 已选择新重试操作</span>}</li>)}</ul></>}<div><button disabled={working} onClick={()=>setChoice(null)}>取消</button><button disabled={working} onClick={()=>{if(choice.unlock){void materialWrites.check(taskId,'composer');setResolutionUnknown(false);setChoice(null)}else void resolve()}}>{choice.unlock?'确认已核对':'确认继续此请求'}</button></div></section></div></DialogFocus>}
 </>
}
