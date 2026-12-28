import { translate } from './i18n'
import {memo,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import type {LearningSource, SourceLines} from '../../shared/types'
import {hostRequest} from './host-request'
import { renderCitedMarkup, renderContentMarkup } from '../../shared/formatted-content'
import { materialExtension } from '../../shared/material-formats'
import { materialTable } from './material-table'

type TextPart = { metadata: { sha256: string }; data: { text: string }; actual_range: { end_bytes: number }; next_cursor: string | null }

export function CitationReader({ task, source }: { task: string; source: LearningSource }) {
  const original = source.original_text
  const root = useRef<HTMLDivElement>(null)
  const [body, setBody] = useState<{ text: string; start: number; end: number; cursor: string | null }>()
  const [loading, setLoading] = useState(false), [failed, setFailed] = useState(false)
  const [request, setRequest] = useState<string | null>(null)
  useEffect(() => {
    if (!original) return
    let active = true
    async function read() {
      if (!original) return
      setLoading(true)
      let cursor = request, text = request ? body!.text : ''
      do {
        const part: TextPart = await hostRequest({ type: 'task.query', task_id: task, query: { type: 'read', input: {
          target: { kind: 'resource', id: original.resource_id }, ...(cursor ? { cursor } : { content: { max_chars: 32000 } })
        } } })
        if (!active) return
        if (part.metadata.sha256 !== original.version) throw Error('Source version changed')
        text += part.data.text
        cursor = part.next_cursor
        if (part.actual_range.end_bytes >= original.end_offset + 4096) break
      } while (cursor)
      const bytes = new TextEncoder().encode(text)
      const start = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, original.start_offset)).length
      const end = start + source.text.length
      if (text.slice(start, end) !== source.text) throw Error('Source range changed')
      setBody({ text, start, end, cursor })
    }
    void read().catch(() => { if (active) setFailed(true) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [task, original, request, source.text])

  const extension = materialExtension(source.label)
  const markup = useMemo(() => body && ['md','markdown','tex'].includes(extension) ? renderCitedMarkup(body.text, body.start, body.end) : undefined, [body, extension])
  const table = useMemo(() => body && ['csv','tsv'].includes(extension) ? materialTable(body.text, extension === 'csv' ? ',' : '\t', !!body.cursor, body.text.length) : null, [body, extension])
  useLayoutEffect(() => {
    if (!body || request) return
    const target = root.current?.querySelector<HTMLElement>('[data-citation-target]')
    const scroll = target?.closest<HTMLElement>('.compare-scroll,.learning-scroll,.reply-source-scroll')
    if (!target || !scroll) return
    const align = () => { scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientHeight * .32 }
    align()
    const observer = new ResizeObserver(align)
    observer.observe(root.current!)
    const stop = () => observer.disconnect()
    scroll.addEventListener('wheel', stop, { passive: true })
    scroll.addEventListener('pointerdown', stop)
    scroll.addEventListener('keydown', stop)
    return () => {
      stop()
      scroll.removeEventListener('wheel', stop)
      scroll.removeEventListener('pointerdown', stop)
      scroll.removeEventListener('keydown', stop)
    }
  }, [body, request])
  if (!original) return source.original_pdf ? null : <CitationContent source={source}/>
  if (failed) return <p role="alert">{translate('引用来源已不可用。')}</p>
  if (!body) return <p role="status">{translate('正在读取正文…')}</p>
  const text = <>{body.text.slice(0,body.start)}<mark data-citation-target>{source.text}</mark>{body.text.slice(body.end)}</>
  return <div className="citation-reader formatted-content" ref={root}>
    {markup ? <div className="material-markdown" dangerouslySetInnerHTML={{ __html: markup }} />
      : table?.rows.length && source.line && source.line <= table.rows.length ? <div className="formatted-content-scroll"><table><tbody>
        {table.rows.map((row,index) => <tr key={index} data-citation-target={index + 1 >= source.line! && index + 1 <= (source.end_line ?? source.line!) || undefined}>{row.map((cell,column) => <td key={column}>{cell}</td>)}</tr>)}
      </tbody></table></div> : extension && extension !== 'txt' ? <pre><code>{text}</code></pre> : <div className="record-value-text">{text}</div>}
    {body.cursor && <button disabled={loading} onClick={() => setRequest(body.cursor)}>{translate('继续阅读')}</button>}
  </div>
}

export const CitationContent = memo(function CitationContent({source}: {source: LearningSource}) {
  const extension = materialExtension(source.label)
  if (['md', 'markdown', 'tex'].includes(extension)) {
    return <div className="formatted-content material-markdown" dangerouslySetInnerHTML={{__html:renderContentMarkup(source.display_markup ?? source.text)}} />
  }
  if (extension === 'csv' || extension === 'tsv') {
    const table = materialTable(source.text, extension === 'csv' ? ',' : '\t', false, source.text.length)
    if (table?.rows.length && !table.clipped) return <div className="formatted-content"><div className="formatted-content-scroll"><table><tbody>
      {table.rows.map((row,index) => <tr key={index}>{row.map((cell,column) => <td key={column}>{cell}</td>)}</tr>)}
    </tbody></table></div></div>
  }
  if (extension && extension !== 'txt' && !source.original_pdf) return <div className="formatted-content"><pre><code>{source.text}</code></pre></div>
  return <mark className="citation-text">{source.text}</mark>
})

export function citationLocation({line, end_line}: SourceLines, page?: number) {
  if (page) return translate('第 {0} 页', page)
  if (!line) return ''
  return end_line && end_line > line ? translate('第 {0}–{1} 行', line, end_line) : translate('第 {0} 行', line)
}

export function citationLabel(source: SourceLines & {label: string; page?: number}) {
  return [source.label, citationLocation(source, source.page)].filter(Boolean).join(' · ')
}

export function CitationPreview({task,material,message}:{task:string;material?:string;message?:string}) {
  const marker = useRef<HTMLSpanElement>(null)
  const [preview,setPreview] = useState<{left:number;top:number;title:string;source?:LearningSource}>()
  useEffect(() => {
    const root = marker.current?.parentElement
    if (!root) return
    let active:HTMLElement|undefined, timer:ReturnType<typeof setTimeout>
    let sequence = 0
    const hide = () => { clearTimeout(timer); active=undefined;setPreview(undefined) }
    const show = (event:Event) => {
      const button = event.target instanceof Element && event.target.closest<HTMLElement>('[data-learning-source]')
      if (!button || !button.dataset.learningSource || button===active) return
      hide(); active=button
      const ticket = ++sequence
      const source_key = button.dataset.learningSource
      timer=setTimeout(async () => {
        let title=translate("引用来源"), source:LearningSource | undefined
        try {
          const result = await hostRequest<LearningSource>(material ? {type:'host.learning.material.source',task_id:task,material_id:material,source_key}
            : {type:'host.learning.source',task_id:task,message_id:message!,source_key})
          title=citationLabel({...result, page:result.original_pdf?.page})
          source=result
        } catch {}
        if (ticket !== sequence || active!==button || !button.isConnected) return
        const rect=button.getBoundingClientRect()
        setPreview({left:Math.max(8,Math.min(innerWidth-328,rect.left)),top:rect.bottom+200<innerHeight?rect.bottom+6:Math.max(6,rect.top-195),title,source})
      },240)
    }
    root.addEventListener('mouseover',show);root.addEventListener('focusin',show)
    window.addEventListener('resize', hide)
    window.addEventListener('scroll', hide, true)
    const events=['mouseout','focusout','click','keydown','scroll']
    for (const name of events) root.addEventListener(name,hide,true)
    return () => {
      active=undefined;clearTimeout(timer)
      window.removeEventListener('resize', hide)
      window.removeEventListener('scroll', hide, true)
      root.removeEventListener('mouseover',show);root.removeEventListener('focusin',show)
      for (const name of events) root.removeEventListener(name,hide,true)
    }
  },[task,material,message])
  return <><span hidden ref={marker}/>{preview && createPortal(<div className="citation-tooltip" role="tooltip" style={{left:preview.left,top:preview.top}}><strong>{preview.title}</strong>
    {preview.source ? <CitationContent source={preview.source}/> : <p>{translate("来源已失效或无法读取。")}</p>}</div>,marker.current?.closest('.next-shell') ?? document.body)}</>
}
