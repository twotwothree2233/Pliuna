import { translate, language } from './i18n'
import { useContext, useEffect, useState } from 'react'
import { StudyContext } from './StudyWorkspace'
import { hostRequest } from './host-request'
import { studyKey } from './study-session'
import { useBusyPhase } from './OperationStatus'
import { useToast } from './Toast'
import { submissionFailure } from './use-learning-submission'
import { useWorkspaceDraft } from './use-window-draft'

type Measurement = { categories:{label:string;bytes:number;coverage:string}[]; measured_at:string;free_bytes?:number;coverage:{missing_resources:number} }
type Inspection = {id:string;phase:string;result?:Measurement}
type Backup = {cancelled:true} | {cancelled?:false;preview_id:string;requires_disconnect:boolean}
type History = {preview_id:string;counts:{tasks:number;messages:number};retained_dependencies:number;expires_at:string}
export type DataWrite = <Result>(operation: Promise<Result>) => Promise<Result>
type Props = {archive(preview:string | undefined, write:DataWrite):Promise<{cancelled?:boolean;bytes:number}>;busy(value:boolean):void;refresh():Promise<void>;refreshRestored():Promise<void>;maintenance():void}

function size(bytes?:number) {
  if (bytes===undefined) return translate("未知")
  const scale=Math.min(4,Math.floor(Math.log(Math.max(1,bytes))/Math.log(1024)))
  return `${Number((bytes/1024**scale).toFixed(2))} ${['B','KiB','MiB','GiB','TiB'][scale]}`
}

function DiskUsage() {
  const [value,setValue]=useState<Measurement>(), [error,setError]=useState(false), [revision,reload]=useState(0)
  useEffect(()=>{
    let live=true, job:Inspection|undefined, timer:ReturnType<typeof setTimeout>
    async function poll() {
      try {
        job=await hostRequest<Inspection>(job ? {type:'storage.inspect.status',job_id:job.id} : {type:'storage.inspect.start',scope:'growth'})
        if (!live) return
        if (job.phase==='running') timer=setTimeout(poll,300)
        else if (job.phase==='completed' && job.result?.categories) setValue(job.result)
        else setError(true)
      } catch { if (live) setError(true) }
    }
    void poll()
    return ()=>{live=false;clearTimeout(timer);if (job?.phase==='running') void hostRequest({type:'storage.inspect.cancel',job_id:job.id}).catch(()=>{})}
  },[revision])
  const total=value?.categories.reduce((sum,item)=>sum+item.bytes,0) ?? 0
  const measure = <button onClick={()=>{setValue(undefined);setError(false);reload(revision+1)}}>{translate('重新测量')}</button>
  return <section className="settings-usage" aria-label={translate("存储占用")}>
    {value ? <><div className="usage-bar" aria-hidden="true">{value.categories.map(item=><i key={item.label} style={{flexGrow:item.bytes}}/>)}</div>
      <div className="usage-labels">{value.categories.map(item=><span key={item.label}>{item.label} {item.coverage==='estimated'?translate("约 "):''}{size(item.bytes)}{item.coverage==='partial'?translate("（部分）"):''}</span>)}</div>
      <details><summary>{translate('已测')} {size(total)} {translate('· 磁盘可用')} {size(value.free_bytes)}</summary>
        <small>{translate('截至')} {new Date(value.measured_at).toLocaleString(language())}{translate('，总量按文件长度统计，库内分类按页估算。不含缓存、恢复副本及未登记文件。')}</small>
        {measure}
      </details>{value.coverage.missing_resources>0 && <small>{translate('{0} 份资料无法测量。', value.coverage.missing_resources)}</small>}</> : <p role="status">{error?translate("无法测量，请等待其他检查结束。"):translate("正在读取本机存储占用…")}</p>}
    {error && measure}
  </section>
}

export function DataSettings({archive,busy,refresh,refreshRestored,maintenance}:Props) {
  const host=useContext(StudyContext)?.capabilities, web=window.pliuna.transport==='web'
  const [history,setHistory]=useState<History>()
  const [status,setStatus]=useState(''), [pending,setPending]=useState(false), [revision,reload]=useState(0)
  const [failed, setFailed] = useState(false)
  const [unconfirmed, setUnconfirmed] = useWorkspaceDraft(host?.workspace_generation ?? '', 'data-unconfirmed', '')
  const [refreshError, setRefreshError] = useState<{ operation: 'clear' | 'restore'; message: string }>()
  const phase = useBusyPhase(pending)
  const notify = useToast()
  function completed(message: string) {
    notify({ message: translate('数据操作已完成'), target: 'data-settings' })
    return message
  }
  async function refreshAfter(operation: 'clear' | 'restore') {
    const restored = operation === 'restore'
    try { await (restored ? refreshRestored() : refresh()) }
    catch (error) {
      setRefreshError({ operation, message: translate(restored ? '恢复已完成，但刷新失败：{0}' : '清理已完成，但刷新失败：{0}', String(error)) })
    }
    return restored ? translate('已恢复备份，原数据可从存储与恢复中回退。') : translate("已清理独立对话历史，学习数据和执行记录已保留。")
  }
  async function run(work:(write: DataWrite)=>Promise<string>) {
    if (pending || unconfirmed) return
    setRefreshError(undefined)
    busy(true);setPending(true);setStatus('');setFailed(false);setHistory(undefined)
    let uncertain = false
    const write: DataWrite = async operation => {
      try { return await operation }
      catch (error) {
        const failure = submissionFailure(error)
        const code = (error as { code?: string })?.code
        uncertain = failure === 'unknown' || (failure === 'rejected' && ['UNKNOWN_RESULT', 'CONNECTION_LOST', 'ARCHIVE_UNAVAILABLE'].includes(code ?? ''))
        throw error
      }
    }
    try { setStatus(await work(write)) }
    catch (error) {
      const reasons:Record<string,string>={ARCHIVE_SPACE:translate("磁盘空间不足，请释放空间。"),ARCHIVE_LIMIT:translate("备份超过 128 MiB 或 10000 个资源。"),ARCHIVE_SCHEMA:translate("此备份与当前数据库结构不兼容。"),ARCHIVE_INVALID:translate("备份格式或校验值不正确。"),STALE_PREVIEW:translate("预览过期或数据已变化，请重新预览。"),MAINTENANCE_EXECUTION_ACTIVE:translate("请先结束运行并处理队列中的请求。"),EEXIST:translate("请选择新的文件名，不覆盖已有文件。")}
      setFailed(true)
      notify({ message: translate(uncertain ? '请核对数据操作结果' : '数据操作失败'), tone: 'danger', target: 'data-settings' })
      const reason = reasons[(error as {code?:string})?.code ?? '']
      if (uncertain) setUnconfirmed(String(error))
      else setStatus(reason ?? String(error))
    } finally { busy(false);setPending(false) }
  }
  return <><h1>{translate("数据与隐私")}</h1><DiskUsage key={revision}/>
    <fieldset className="data-controls" disabled={pending || !!unconfirmed} aria-busy={!!phase}>
      <div><div><b>{translate("数据位置")}</b><small>{web?translate("Web 使用宿主工作区，打开目录和 ZIP 迁移请使用桌面端。"):translate("本机 Pliuna 应用数据目录")}</small></div>
        {!web && <button onClick={()=>void run(async()=> (await hostRequest<{opened:boolean}>({type:'host.application',action:'reveal_data'})).opened?translate("已打开数据目录。"):translate("无法打开数据目录。"))}>{translate("打开数据目录")}</button>}</div>
      <div className="setting-row"><div><b>{translate('匿名使用统计')}</b><small>{translate('未接入统计服务，不采集使用数据。')}</small></div><input type="checkbox" aria-label={translate('匿名使用统计')} title={translate('未启用')} disabled checked={false} /></div>
      <div><div><b>{translate("导出全部数据")}</b><small>{translate("未加密 ZIP，含已保存的业务库和资料，不含密钥、插件授权或未发送输入。上限 128 MiB，请妥善保管。")}</small></div>
        <button disabled={web} onClick={()=>void run(async write=>{const result=await archive(undefined, write);return result.cancelled?translate("已取消导出。"):completed(translate("备份已导出 · {0}", size(result.bytes)))})}>{translate("导出 ZIP")}</button></div>
      <div><div><b>{translate('导入备份')}</b><small>{translate('选择可信 ZIP 后将立即替换整个工作区，并保留导入前的恢复点。')}</small></div>
        <button disabled={web} onClick={()=>void run(async write=>{
          const backup=await hostRequest<Backup>({type:'host.workspace.archive',action:'inspect'})
          if(backup.cancelled)return translate('已取消选择。')
          if(backup.requires_disconnect)return translate('检测到本机模型连接、渠道或插件授权。请在无授权的工作区导入，避免沿用授权。')
          if(!backup.preview_id)return translate('备份格式或校验值不正确。')
          const result = await archive(backup.preview_id, write)
          if (result.cancelled) return translate('已取消选择。')
          reload(revision+1)
          return completed(await refreshAfter('restore'))
        })}>{translate('选择 ZIP 并恢复')}</button></div>
      <div><div><b>{translate("清空对话历史")}</b><small>{translate("仅移除独立侧栏对话及其上下文。保留任务、讲义、作答、卡片、来源与执行记录，不是物理擦除。")}</small></div>
        <button className="danger" disabled={!host?.features.some(item=>item.id==='host.messages.clear' && item.available)} onClick={()=>void run(async()=>{setHistory(await hostRequest<History>({type:'host.messages.clear',action:'preview',scope:'workspace'}));return ''})}>{translate("预览清理")}</button></div>
      {history && host && <section><p>{translate("涉及")} {history.counts.tasks} {translate("个任务，移除")} {history.counts.messages} {translate("条消息，保留")} {history.retained_dependencies} {translate("条关联消息。预览有效至")} {new Date(history.expires_at).toLocaleTimeString()}{translate("。如需回退，请先创建恢复点。")}</p>
        <button disabled={!history.counts.messages} className="danger" onClick={()=>void run(async write=>{
          await write(hostRequest({type:'host.messages.clear',action:'confirm',preview_id:history.preview_id,confirm:true,...studyKey(host)}))
          return completed(await refreshAfter('clear'))
        })}>{translate("确认清空对话")}</button><button onClick={()=>setHistory(undefined)}>{translate("取消清理")}</button></section>}
      {!unconfirmed && <div><div><b>{translate("高级维护")}</b><small>{translate("管理本机恢复点、检查资源和清理缓存。")}</small></div><button onClick={maintenance}>{translate("前往存储与恢复")}</button></div>}
    </fieldset>{(phase || status || unconfirmed) && <p className="data-result" role={failed || unconfirmed || refreshError ? 'alert' : 'status'} data-phase={phase}>
      {phase ? translate(phase === 'long' ? '正在等待数据操作结果…' : '正在处理…') : status}
      {refreshError && <><br />{refreshError.message} <button disabled={pending} onClick={() => void run(() => refreshAfter(refreshError.operation))}>{translate('重试刷新')}</button></>}
      {unconfirmed && <>
        {translate("操作未确认，请核对维护状态。{0}", unconfirmed)}
        <button onClick={maintenance}>{translate('前往存储与恢复')}</button>
        <button onClick={() => { setUnconfirmed(''); setFailed(false) }}>{translate('已核对原结果，解除暂停')}</button>
      </>}
    </p>}</>
}
