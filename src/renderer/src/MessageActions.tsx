import { translate, language } from './i18n'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { TaskMessage } from '../../shared/types'

export type MessageLink = { kind: 'quote' | 'edit'; id: string; preview: string }
export const MessageComposer = createContext<{
  link?: MessageLink
  choose?(message: TaskMessage, prompt?: string): void
  clear(): void
  locate(id: string): void
} | null>(null)

export type VersionControls = { locked: boolean; generate(): void; select(id: string): void }
let stopReading: (() => void) | undefined

function ReadAloud({ text }: { text: string }) {
  const [reading, setReading] = useState(false), [error, setError] = useState('')
  const stop = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => stop.current?.(), [text])
  function read() {
    if (stop.current) return stop.current()
    stopReading?.()
    setError('')
    try {
      const voice = speechSynthesis.getVoices().find(item => item.localService && item.lang.split(/[-_]/)[0]?.toLowerCase() === language().split('-')[0])
      if (!voice) return setError(translate("未找到本地中文语音，请安装后重试。"))
      const speech = new SpeechSynthesisUtterance(Array.from(text).slice(0, 300).join(''))
      speech.lang = voice.lang
      speech.voice = voice
      function finish() {
        speech.onend = speech.onerror = null
        stopReading = stop.current = undefined
        setReading(false)
      }
      stopReading = stop.current = () => { finish(); speechSynthesis.cancel() }
      speech.onend = finish
      speech.onerror = () => { finish(); setError(translate("本地朗读失败，请重试。")) }
      setReading(true)
      speechSynthesis.speak(speech)
    } catch { stop.current?.(); setError(translate("当前环境不支持朗读。")) }
  }
  return <><button type="button" data-read-aloud title={translate("使用本地中文语音朗读前 300 字")} onClick={read}>{reading ? translate("停止朗读") : translate("朗读")}</button>{error && <small role="status">{error}</small>}</>
}

export function MessageActions({ message, children, controls, saveNote }: { message: TaskMessage; children?: ReactNode; controls?: VersionControls; saveNote?(): void }) {
  const composer = useContext(MessageComposer)
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    if (!feedback) return
    const timer = setTimeout(() => setFeedback(''), 1200)
    return () => clearTimeout(timer)
  }, [feedback])
  if (!composer || !message.text.trim() || message.truncated) return children
  const user = message.role === 'user'
  const partial = message.kind === 'message.assistant.partial'
  if (!user && message.delivery !== 'learning-sidebar' && message.kind !== 'harness.answer') return children
  async function copy() {
    try { await navigator.clipboard.writeText(message.text); setFeedback(translate("已复制 ✓")) }
    catch { setFeedback(translate("复制失败")) }
  }
  return <div className="conversation-actions message-actions">
    {controls && (message.version_count ?? 0) > 1 && <span className="reply-pager">
      <button type="button" aria-label={translate("上一版")} disabled={controls.locked || !message.previous_version_id} onClick={() => controls.select(message.previous_version_id!)}>‹</button>
      <span aria-live="polite">{message.ordinal} / {message.version_count}</span>
      <button type="button" aria-label={translate("下一版")} disabled={controls.locked || !message.next_version_id} onClick={() => controls.select(message.next_version_id!)}>›</button>
    </span>}
    {partial && <small>{translate("· 已停止")}</small>}
    {user && composer.choose && <button type="button" title={translate("编辑后重发")} onClick={() => composer.choose?.(message)}>{translate("编辑")}</button>}
    <button type="button" aria-live="polite" onClick={() => void copy()}>{feedback || translate("复制")}</button>
    {controls && <button type="button" className={partial ? 'reply-continue' : undefined} disabled={controls.locked} onClick={controls.generate}>{partial ? translate("继续生成") : translate("重新生成")}</button>}
    {!user && !partial && composer.choose && <button type="button" onClick={() => composer.choose?.(message)}>{translate("引用并追问")}</button>}
    {!user && !partial && composer.choose && <ReadAloud text={message.text} />}
    {!user && !partial && saveNote && <button type="button" onClick={saveNote}>{translate('存为笔记')}</button>}
    {children}
  </div>
}
