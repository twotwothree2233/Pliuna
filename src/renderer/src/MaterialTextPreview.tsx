import { translate } from './i18n'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MaterialPosition } from '../../shared/learning-guidance'
import { renderContentMarkup } from '../../shared/formatted-content'
import { materialExtension } from '../../shared/material-formats'
import { materialTable } from './material-table'
import { hostRequest } from './ModelSettings'

const previewChars = 8000
const maxCachedChars = 128 * 1024
type Part = { data: { text: string }; next_cursor: string | null; content_version: string }

export function isPlainTextMaterial(mediaType?: string) {
  return mediaType === 'text/plain' || mediaType === 'text/plain; charset=utf-8'
}

export function MaterialTextPreview({ taskId, resourceId, name, libraryVersion, onGuide }: { taskId: string; resourceId: string; name?: string; libraryVersion?: string; onGuide?(value: MaterialPosition): void }) {
  const [request, setRequest] = useState<{ cursor: string | null }>({ cursor: null })
  const [preview, setPreview] = useState<{ text: string; cursor: string | null; version: string; windowed: boolean } | null>(null)
  const [busy, setBusy] = useState(true), [error, setError] = useState('')
  const [raw, setRaw] = useState(false)
  const [rowLimit, setRowLimit] = useState(50)
  const textNode = useRef<HTMLPreElement>(null)
  const [guideError, setGuideError] = useState('')
  useEffect(() => {
    let active = true
    const cursor = request.cursor
    setBusy(true)
    setError('')
    void hostRequest<Part>(libraryVersion ? { type: 'host.library', action: 'preview', id: resourceId, version: libraryVersion, offset: Number(cursor) } : { type: 'task.query', task_id: taskId, query: { type: 'read', input: {
      target: { kind: 'resource', id: resourceId }, ...(cursor ? { cursor } : { content: { max_chars: previewChars } })
    } } }).then(part => {
      if (!active) return
      const previous = cursor ? preview : null
      if ((libraryVersion && libraryVersion !== part.content_version) || (previous && previous.version !== part.content_version)) throw Error(translate("材料已变化"))
      const append = previous && previous.text.length + part.data.text.length <= maxCachedChars
      setPreview({ text: append ? previous.text + part.data.text : part.data.text, cursor: part.next_cursor, version: part.content_version, windowed: Boolean(previous && (!append || previous.windowed)) })
    }).catch(() => { if (active) setError(translate("无法读取正文。")) })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [taskId, resourceId, libraryVersion, request])

  const text = preview?.text ?? ''
  const extension = materialExtension(name)
  const isMarkdown = !preview?.windowed && ['md', 'markdown'].includes(extension)
  const renderMarkdown = !raw && isMarkdown
  const delimiter = extension === 'csv' ? ',' : extension === 'tsv' ? '\t' : null
  const table = useMemo(() => delimiter && !preview?.windowed && !raw ? materialTable(text, delimiter, !!preview?.cursor, rowLimit) : null, [delimiter, preview, raw, text, rowLimit])
  const showTable = !!table?.rows.length
  const renderSource = !!extension && !['txt', 'md', 'markdown'].includes(extension)
  const html = useMemo(() => renderMarkdown ? renderContentMarkup(text) : '', [renderMarkdown, text])
  function restart() { setPreview(null); setRequest({ cursor: null }) }
  const selectText = () => {
    const selection = window.getSelection(), node = textNode.current
    if (!preview || preview.windowed || !node || !selection?.rangeCount || selection.isCollapsed) { setGuideError(translate("请在原文中选中一段文字。")); return }
    const range = selection.getRangeAt(0)
    if (!node.contains(range.startContainer) || !node.contains(range.endContainer)) { setGuideError(translate("请只选择这份材料中的文字。")); return }
    const prefix = document.createRange(), encoder = new TextEncoder()
    prefix.selectNodeContents(node); prefix.setEnd(range.startContainer, range.startOffset)
    const start = encoder.encode(prefix.toString()).length, end = start + encoder.encode(range.toString()).length
    if (end <= start || end - start > 2048) { setGuideError(translate("请选择更短的一段文字。")); return }
    setGuideError(''); onGuide?.({ resource_id: resourceId, version: preview.version, start, end })
  }

  return <section className="material-text-preview" aria-label={translate("材料正文")} aria-busy={busy}>
    {error && <p role="alert" className="error">{error} <button onClick={() => setRequest({ ...request })}>{translate("重试")}</button>{request.cursor && <button onClick={restart}>{translate("从头读取")}</button>}</p>}
    {!preview && busy && <p className="record-caption" role="status">{translate("正在读取正文…")}</p>}
    {preview && (text.length ? <>
      {isMarkdown && <div className="material-format-tools"><button onClick={() => setRaw(!raw)}>{raw ? translate('返回预览') : translate('查看原文')}</button></div>}
      {onGuide && !preview.windowed && <div className="inline-actions">
        {!renderMarkdown && !showTable && <button type="button" onMouseDown={event => event.preventDefault()} onClick={selectText}>{translate("就所选文字提问")}</button>}
        {guideError && <span role="status">{guideError}</span>}
      </div>}
      {delimiter && !preview.windowed && (showTable || raw) && <div className="material-format-tools">
        {showTable && table.clipped && <span>{translate("显示前")} {table.rows.length} {translate("行，每行最多 16 列")}</span>}
        <button disabled={busy} onClick={() => setRaw(!raw)}>{raw ? translate("返回表格") : translate("查看原文")}</button>
      </div>}
      {showTable ? <div className="material-table-scroll" role="region" aria-label={translate("表格滚动区域")} tabIndex={0}>
        <table aria-label={translate("表格预览")}><tbody>{table.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody></table>
      </div> : renderMarkdown ? <div className="material-markdown" dangerouslySetInnerHTML={{ __html: html }} />
        : onGuide && !preview.windowed ? <pre className={renderSource ? 'material-code' : 'record-value-text'} ref={textNode} tabIndex={0}>{text}</pre>
        : renderSource ? <pre className="material-code"><code>{text}</code></pre>
        : <div className="record-value-text">{text}</div>}
    </> : <p className="muted">{translate("文件没有正文。")}</p>)}
    {showTable && table.moreRows && <button onClick={() => setRowLimit(value => value + 50)}>{translate('加载更多')}</button>}
    {preview && (!showTable || !table.moreRows) && (preview.cursor || preview.windowed) && <div className="material-preview-actions">
      {preview.cursor && <button disabled={busy || !!error} onClick={() => setRequest({ cursor: preview.cursor })}>{busy ? translate("正在读取…") : translate("继续阅读")}</button>}
      {preview.windowed && <><span>{translate("当前显示后续正文")}</span><button disabled={busy} onClick={restart}>{translate("回到开头")}</button></>}
    </div>}
  </section>
}
