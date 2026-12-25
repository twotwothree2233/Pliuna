import { useEffect, useState } from 'react'
import type { BankEntry, BankPage, BankRequest } from '../../shared/learning-practice'
import type { HostCapabilities } from '../../shared/types'
import { hostRequest } from './host-request'
import { translate } from './i18n'
import { PracticeContent } from './PracticeContent'
import { studyKey, studyWrite } from './study-session'
import { WorkspaceIcon } from './WorkspaceIcon'

export function PracticeDirectory({ task, host, documentId, open }: {
  task: string; host?: HostCapabilities; documentId?: string; open(document?: string): void
}) {
  const [kind, setKind] = useState<BankRequest['kind']>('quiz')
  const [cursor, setCursor] = useState(0)
  const [page, setPage] = useState<BankPage>()
  const [selected, setSelected] = useState<BankEntry>()
  const [preview, setPreview] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const result = await hostRequest<BankPage>({ type: 'host.learning.bank', task_id: task, kind, action: 'list', cursor })
        if (!live) return
        if (!result.items.length && cursor) setCursor(Math.max(0, cursor - 10))
        setPage(result)
      } catch { if (live) setFailed(true) }
      if (live && expanded) timer = setTimeout(load, 3000)
    }
    void load()
    return () => { live = false; clearTimeout(timer) }
  }, [task, kind, cursor, refresh, expanded, documentId])
  async function decide(entry: BankEntry, confirm: boolean) {
    if (busy || !host) return
    setBusy(true)
    try {
      await studyWrite({ type: 'host.learning.bank', action: 'decide', task_id: task, kind, id: entry.id, revision: entry.revision,
        token: entry.token, confirm, ...studyKey(host) })
      if (confirm && documentId && documentId === entry.document) open()
      setSelected(undefined); setRefresh(value => value + 1)
    } catch { setFailed(true) } finally { setBusy(false) }
  }
  const current = page?.items.find(entry => entry.document === documentId)
  return <section className="study-quiz practice-directory" aria-label={translate('练习目录')}>
    <div className="practice-bank-row">
      <button aria-expanded={expanded} disabled={busy} onClick={() => { setExpanded(!expanded); setSelected(undefined) }}>
        <WorkspaceIcon name="doc" />{translate('练习目录')}<WorkspaceIcon name="chevron" />
      </button>
      {current && <span>{current.title}</span>}
    </div>
    {expanded && <>
      <div className="practice-bank-row">{(['quiz', 'question'] as const).map(value => <button key={value} aria-pressed={kind === value} disabled={busy}
        onClick={() => { if (value !== kind) { setPage(undefined); setKind(value); setCursor(0); setSelected(undefined) } }}>
        {value === 'quiz' ? translate('试卷') : translate('题库')}</button>)}</div>
      {failed && <button onClick={() => { setFailed(false); setRefresh(value => value + 1) }}>{translate('重新读取练习')}</button>}
      {page && !page.items.length && <p>{translate('暂无练习')}</p>}
      {page?.items.map(entry => {
        const pending = entry.token || selected?.id === entry.id && selected.revision === entry.revision
        return <div key={entry.id} className="practice-bank-row">
          {entry.document && kind === 'quiz' ? <button disabled={busy} aria-current={entry.document === documentId ? 'page' : undefined}
            onClick={() => { open(entry.document!); setExpanded(false); setSelected(undefined) }}>{entry.title}</button> : <div className="practice-bank-question">
              <button aria-expanded={preview === entry.id} onClick={() => setPreview(preview === entry.id ? undefined : entry.id)}><PracticeContent text={entry.title} /></button>
              {preview === entry.id && entry.choices && <ol type="A">{entry.choices.map((choice, index) => <li key={index}><PracticeContent text={choice} /></li>)}</ol>}
            </div>}
          {!entry.id.startsWith('legacy:') && <small>v{entry.revision}</small>}
          {host && !entry.id.startsWith('legacy:') && (pending ? <>
            <button disabled={busy} onClick={() => entry.token ? void decide(entry, false) : setSelected(undefined)}>{translate('取消')}</button>
            <button disabled={busy} onClick={() => void decide(entry, true)}>{translate('确认删除')}</button>
          </> : <button disabled={busy} aria-label={translate('删除「{0}」', entry.title)} onClick={() => setSelected(entry)}><WorkspaceIcon name="trash" /></button>)}
        </div>
      })}
      {(!!cursor || page?.next_cursor != null) && <div className="practice-bank-row">
        <button disabled={busy || !cursor} onClick={() => setCursor(cursor - 10)}>{translate('上一页')}</button>
        <button disabled={busy || !page?.next_cursor} onClick={() => setCursor(page!.next_cursor!)}>{translate('下一页')}</button>
      </div>}
    </>}
  </section>
}
