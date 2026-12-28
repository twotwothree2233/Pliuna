import { translate } from './i18n'
import { useContext, useEffect, useState } from 'react'
import type { HostCapabilities } from '../../shared/types'
import type { LibraryImport } from '../../shared/library'
import { hostRequest } from './host-request'
import { definitiveRejection, type MaterialWrites } from './material-writes'
import { stages } from '../../shared/library'
import { WorkspaceIcon } from './WorkspaceIcon'
import { StudyContext } from './StudyWorkspace'
import { Library } from './Library'
import { useBusyPhase } from './OperationStatus'
import { useToast } from './Toast'

type Props = { task?: string; enabled: boolean; writes: MaterialWrites; open(): boolean; report(message: string): void }
export function LibraryIntake({ task, enabled, writes, open, report }: Props) {
  const library = useContext(StudyContext)?.page === translate('资料')
  const notify = useToast()
  const [version, setVersion] = useState(0)
  const [over, setOver] = useState(false), [entry, setEntry] = useState(false)
  const [text, setText] = useState(''), [notice, setNotice] = useState(''), [error, setError] = useState('')
  const [actionPending, setActionPending] = useState<'pick' | 'drop' | 'text'>()
  const [unconfirmed, setUnconfirmed] = useState(false)
  const busy = actionPending !== undefined
  const blocked = !enabled || busy || unconfirmed
  const phase = useBusyPhase(busy)
  const [jobs,setJobs] = useState<{ job_id:string; state:string; completed:number; error:string | null }[]>([])
  useEffect(() => {
    if (task || !jobs.some(job => ['queued','running'].includes(job.state))) return
    let current = true
    const timer = setTimeout(() => {
      void Promise.all(jobs.map(job => hostRequest<typeof job>({ type:'host.job',action:'status',job_id:job.job_id })))
        .then(rows => { if (current) setJobs(rows) }).catch(reason => { if (current) setError(String(reason)) })
    }, 600)
    return () => { current = false; clearTimeout(timer) }
  }, [task,jobs])
  async function standalone(action: 'pick' | 'drop' | 'text', handles?: string[]) {
    if (blocked) return
    setActionPending(action); setNotice(''); setError('')
    let submitted = false
    try {
      const host = await hostRequest<HostCapabilities>({ type: 'host.capabilities' })
      const registration = { batch_id: `material-v2:${crypto.randomUUID()}`, workspace_generation: host.workspace_generation, expected_epoch: host.runtime_epoch }
      const request: LibraryImport = { type: 'host.library.import', registration, ...(action === 'drop' ? { action, file_handles: handles! } : action === 'text' ? { action, text, title: text.trim().slice(0,40) } : { action }) }
      submitted = true
      const result = await hostRequest<{ items: { job_id:string; reused?: boolean }[] }>(request)
      if (result.items.length) {
        const reused = result.items.filter(item => item.reused).length
        const jobs = [...new Set(result.items.map(item => item.job_id))]
        if (library) setVersion(value => value + 1)
        else setJobs(jobs.map(job_id => ({job_id,state:'queued',completed:0,error:null})))
        setNotice(reused ? translate('新增 {0} 份资料，复用 {1} 份已有资料。', result.items.length - reused, reused)
          : translate("已接收 {0} 份资料，可在资料库查看。", result.items.length))
        notify({ message: translate('导入请求已接收'), tone: 'info' })
        if (action === 'text') { setText(''); if (library) setEntry(false) }
      }
    } catch (reason) {
      if (submitted && !definitiveRejection(reason)) {
        setUnconfirmed(true)
        setVersion(value => value + 1)
      }
      setError(String(reason))
      notify({ message: translate('请查看资料导入结果'), tone: 'danger' })
    } finally { setActionPending(undefined) }
  }
  useEffect(() => {
    const files = (event: DragEvent) => event.dataTransfer?.types.includes('Files')
    const enter = (event: DragEvent) => {
      if (!files(event)) return
      event.preventDefault()
      setOver(!document.querySelector('[aria-modal=true]') && !(event.target instanceof Element && event.target.closest('.markdown-editor')))
    }
    const leave = (event: DragEvent) => { if (!event.relatedTarget) setOver(false) }
    const drop = async (event: DragEvent) => {
      if (!files(event)) return
      event.preventDefault(); setOver(false)
      if (blocked || !window.pliuna.dropHandles || document.querySelector('[aria-modal=true]')) return
      if (task && !open()) return
      try {
        const handles = await window.pliuna.dropHandles(Array.from(event.dataTransfer!.files))
        if (!task) { if (!library) setEntry(true); await standalone('drop', handles); return }
        if (writes.unknown(task,'library')) throw Error(translate("请先核对上次导入结果"))
        await writes.start('library', { type: 'host.library.import', action: 'drop', task_id: task, file_handles: handles })
      } catch (error) { report(String(error)) }
    }
    window.addEventListener('dragover', enter, true); window.addEventListener('dragleave', leave); window.addEventListener('drop', drop)
    return () => { window.removeEventListener('dragover', enter, true); window.removeEventListener('dragleave', leave); window.removeEventListener('drop', drop) }
  })
  const intake = <>
    {over && <div className="library-drop" role="status" data-allowed={!!window.pliuna.dropHandles && !blocked}>
      <WorkspaceIcon name="upload" />
      {!window.pliuna.dropHandles ? translate("网页版请使用选择文件或粘贴文本") : blocked ? translate("当前不可导入") : task ? translate("松开即可导入并绑定到当前任务") : translate("松开即可加入资料库")}
    </div>}
    {!task && <div className="library-intake">{!library && <button onClick={() => setEntry(!entry)}>{translate("先导入资料")}</button>}
      {(entry || library) && <section>{!library && <p>{translate("仅入库，不绑定任务。每批最多 16 MiB。")}</p>}
        <button aria-busy={!!phase && actionPending === 'pick'} disabled={blocked} onClick={() => void standalone('pick')}>{library && <WorkspaceIcon name="upload" />}{translate("选择文件导入")}</button>
        {library && <button aria-expanded={entry} onClick={() => setEntry(!entry)}>{translate('粘贴文本')}</button>}
        {library && <span className="library-drop-title">{window.pliuna.dropHandles && <b>{translate('把文件拖到这里')} · </b>}{translate('仅入库，不绑定任务。每批最多 16 MiB。')}</span>}
        {entry && <><textarea aria-label={translate("独立资料文本")} disabled={busy} value={text} onChange={event => setText(event.target.value)} />
        <button aria-busy={!!phase && actionPending === 'text'} disabled={blocked || !text.trim()} onClick={() => void standalone('text')}>{translate("保存到资料库")}</button></>}
        <p role="status">{phase ? translate(phase === 'long' ? '正在等待导入结果…' : '正在处理…') : translate(notice)}</p>
        {(error || unconfirmed) && <p role="alert" className="error">{error} {unconfirmed && <>
          {translate('请先核对上次导入结果')}
          <button onClick={() => { setUnconfirmed(false); setError('') }}>{translate('已核对原结果，解除暂停')}</button>
        </>}</p>}
        {jobs.map((job,index) => <p key={job.job_id}>{translate("资料")} {index+1} · {job.state === 'succeeded' ? translate("已解析") : job.state === 'cancelled' ? translate("已取消") : job.error === 'PDF_NO_TEXT' ? translate("没有文字层，可在资料库中重试") : translate(job.error ?? stages[job.completed] ?? '')}</p>)}
      </section>}
    </div>}
  </>
  return !task && library ? <Library taskId="" active={enabled && !busy} version={version}>{intake}</Library> : intake
}
