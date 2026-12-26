import { useEffect, useState } from 'react'
import type { LibraryItem, LibraryPage } from '../../shared/library'
import { materialExtension } from '../../shared/material-formats'
import { hostRequest } from './host-request'
import { translate } from './i18n'

type Part = { page: number; text: string }

export function OfficePreview({ item }: { item: LibraryItem }) {
  const [parts, setParts] = useState<Part[]>([])
  const [cursor, setCursor] = useState<string>()
  const [next, setNext] = useState<string | null>()
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const ready = (item.job?.completed ?? 0) >= 3
  useEffect(() => {
    if (!ready) return
    let current = true
    setError(false)
    setNext(undefined)
    void hostRequest<LibraryPage<Part>>({ type: 'host.library.process', action: 'result', ...item.resource_ref, limit: 20, ...(cursor ? { cursor } : {}) })
      .then(page => {
        if (!current) return
        setParts(previous => {
          const result = cursor ? previous.slice() : []
          for (const part of page.items) {
            const last = result.at(-1)
            if (last?.page === part.page) result[result.length - 1] = { page: part.page, text: last.text + part.text }
            else result.push(part)
          }
          return result
        })
        setNext(page.next_cursor)
      }).catch(() => { if (current) setError(true) })
    return () => { current = false }
  }, [ready, item.id, item.resource_ref.version, cursor, attempt])
  if (!ready) return <p role="status">{item.job?.error ? translate(item.job.error) : item.job?.state === 'cancelled' ? translate('已取消') : translate('正在处理…')}</p>
  const extension = materialExtension(item.title)
  return <section aria-label={translate('材料正文')}>
    {parts.map(part => {
      if (extension === 'xlsx') {
        const [name, ...rows] = part.text.split('\n')
        return <section key={part.page}><h3>{name}</h3><div className="material-table-scroll" data-note-page={part.page} tabIndex={0}>
          <table aria-label={name}><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.split('\t').map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody></table>
        </div></section>
      }
      return <section className="office-page" key={part.page}>
        {extension === 'pptx' && <small>{translate('第 {0} 页', part.page)}</small>}
        <div data-note-page={part.page}>{part.text}</div>
      </section>
    })}
    {error ? <p role="alert">{translate('无法读取正文。')} <button onClick={() => setAttempt(value => value + 1)}>{translate('重试')}</button></p>
      : next === undefined ? <p role="status">{translate('正在读取正文…')}</p>
      : next && <button onClick={() => setCursor(next)}>{translate('继续阅读')}</button>}
  </section>
}
