import { useEffect, useRef, useState, type RefObject } from 'react'
import { isolateHistory } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { renderContentMarkup, explanationMarkdown } from '../../shared/formatted-content'
import { useSubmissionWorkspace } from './submission-workspace'
import { hostRequest } from './host-request'
import { modelErrorMessage } from './model-errors'
import { language, translate } from './i18n'
import { WorkspaceIcon } from './WorkspaceIcon'
import { NoteSources, type Choice } from './NoteSources'

const editActions = [
  ['整理排版', '保留原文信息和措辞，按内容组织标题、分段、列表和重点，只优化排版。'],
  ['提炼要点', '把内容整理为简明的复习要点，保留关键条件、结论和例子。'],
  ['转成表格', '将可比较的信息整理成有表头的表格，不适合放入表格的内容保留为正文。'],
  ['讲得简单些', '用初学者容易理解的语言改写，保留术语并解释含义，必要时举一个简单例子。']
] as const
const startActions = [
  ['生成提纲', '根据任务主题和给出的材料，写一份由浅入深的学习笔记提纲。'],
  ['概念速记', '整理这个主题的核心概念、直观解释和容易混淆的地方。'],
  ['复习清单', '列出具体可自测的复习清单，每项包含一个问题和一句答案。']
] as const

type Options = {
  editor: RefObject<EditorView | null>; task: string; quote: string; selected: boolean; empty: boolean
  disabled: boolean; onBusy(busy: boolean): void
}

export function useNoteAssistant({ editor, task, quote, selected, empty, disabled, onBusy }: Options) {
  const { epoch, modelId, configureModel } = useSubmissionWorkspace()
  const [open, setOpen] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [choices, setChoices] = useState<Choice[]>([])
  useEffect(() => { setChoices([]) }, [task, epoch])
  const [partial, setPartial] = useState<string | null>(null)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const stream = useRef<HTMLDivElement>(null)
  const cancel = useRef<(() => void) | null>(null)
  const completed = useRef<number | null>(null)
  const running = partial !== null
  useEffect(() => () => { cancel.current?.() }, [task, epoch])
  useEffect(() => {
    if (!running) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || !editor.current?.dom.isConnected) return
      const dialog = Array.from(document.querySelectorAll('[role=dialog]')).at(-1)
      if (dialog && !dialog.contains(editor.current.dom)) return
      event.preventDefault()
      event.stopPropagation()
      cancel.current?.()
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [running, editor])
  useEffect(() => {
    if (running || completed.current === null || !editor.current) return
    const view = editor.current
    const start = completed.current
    completed.current = null
    view.focus()
    view.dispatch({ effects: EditorView.scrollIntoView(start, { y: 'start' }) })
  }, [running, editor])
  useEffect(() => {
    if (stream.current) stream.current.scrollTop = stream.current.scrollHeight
  }, [partial])

  function toggle() {
    if (running || disabled) return
    setOpen(!open)
    setError('')
    if (open) editor.current?.focus()
    else requestAnimationFrame(() => input.current?.focus())
  }

  async function generate(instruction: string) {
    if (!instruction.trim() && choices.length) instruction = translate('根据所选来源整理学习笔记，保留已有内容，补充关键概念、例子和出处。')
    const view = editor.current
    if (!view || view.state.readOnly || disabled || cancel.current || !instruction.trim() || !modelId) return
    const { doc, selection } = view.state
    const range = selection.main
    const from = range.empty ? 0 : range.from
    const to = range.empty ? doc.length : range.to
    const text = doc.sliceString(from, to)
    const base = { type: 'host.learning.note.assist', task_id: task, expected_epoch: epoch, request_id: crypto.randomUUID() } as const
    let timer: number | undefined
    const finish = () => {
      window.clearTimeout(timer)
      cancel.current = null
      setPartial(null)
      onBusy(false)
    }
    const stop = () => {
      finish()
      void hostRequest({ ...base, action: 'cancel' }).catch(() => {})
    }
    cancel.current = stop
    setPartial('')
    onBusy(true)
    setError('')
    const progress = async () => {
      const update = await hostRequest<{ text: string }>({ ...base, action: 'progress' }).catch(() => null)
      if (cancel.current !== stop) return
      if (update?.text) setPartial(update.text)
      timer = window.setTimeout(progress, 160)
    }
    timer = window.setTimeout(progress, 160)
    try {
      const result = await hostRequest<{ text: string }>({ ...base, action: 'generate', model_config_id: modelId,
        instruction, text, quote: range.empty ? quote : '', language: language(), sources: choices.map(item => item.ref) })
      if (cancel.current !== stop || editor.current !== view || view.state.doc !== doc) return
      const insert = text.trim() ? text.replace(text.trim(), () => result.text) : result.text
      if (insert !== text) view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length },
        annotations: isolateHistory.of('full'), userEvent: 'input.assist' })
      setPrompt('')
      setChoices([])
      setOpen(false)
      completed.current = from
    } catch (reason) {
      if (cancel.current !== stop) return
      const code = (reason as { code?: string }).code
      setError(code === 'NOTE_SOURCE_UNAVAILABLE' || code === 'SOURCE_STALE' ? translate('引用已变更或没有可读正文，请重新选择。') :
        choices.length && code === 'CONTEXT_BUDGET_EXCEEDED' ? translate('超过模型上下文容量，请减少引用或改选小节、页码。') :
        code === 'NOTE_IMAGES_CHANGED' ? translate('图片引用发生变化，已保留原稿。请选中文字再试。') :
        code === 'NOTE_EMPTY_RESULT' ? translate('没有生成可用内容，请换个说法再试。') : modelErrorMessage(reason))
    } finally { if (cancel.current === stop) finish() }
  }

  const trigger = <button className="md-assist-toggle" type="button" disabled={disabled || running} aria-expanded={open} aria-keyshortcuts="Meta+J Control+J"
    onMouseDown={event => event.preventDefault()} onClick={toggle}>
    <WorkspaceIcon name="sparkle" />{translate('AI 帮写')}
  </button>
  const panel = open && <div className="md-assist" role="group" aria-label={translate('笔记助手')} onMouseDown={event => {
    if (event.target instanceof Element && event.target.closest('button')) event.preventDefault()
  }} onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); if (running) cancel.current?.(); else toggle() }
  }}>
    {!modelId ? <div className="md-assist-row"><span>{translate('请先在设置中配置 AI 主模型。')}</span>
      <button type="button" onClick={configureModel}>{translate('配置模型')}</button></div> : <>
      <div className="md-assist-row">
        <span>{selected ? translate('选中内容') : empty ? translate('新笔记') : translate('全文')}</span>
        <input ref={input} aria-label={translate('帮写要求')} placeholder={choices.length ? translate('按引用生成，或输入具体要求…') : empty ? translate('想记什么？例如：写一份向量的入门笔记') : translate('例如：把这些内容改成问答，重点加粗')}
          value={prompt} disabled={running || disabled} onChange={event => setPrompt(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); void generate(prompt) }
          }} />
        {running ? <button type="button" onClick={() => cancel.current?.()}>{translate('停止生成')}</button> :
          <button type="button" className="primary" disabled={(!prompt.trim() && !choices.length) || disabled} onClick={() => void generate(prompt)}>{translate('生成笔记')}</button>}
      </div>
      {!running && <NoteSources key={`${task}:${epoch}`} task={task} choices={choices} change={value => { setChoices(value); setError('') }} />}
      {!running && <div className="md-assist-actions">{(empty ? startActions : editActions).map(([label, instruction]) =>
        <button type="button" key={label} disabled={disabled} onClick={() => void generate(translate(instruction))}>{translate(label)}</button>)}</div>}
    </>}
    {error && <div role="alert">{error}</div>}
  </div>
  const preview = running && <div ref={stream} className="md-assist-output formatted-content note-markdown" role="status" aria-label={translate('生成中')}
    dangerouslySetInnerHTML={{ __html: partial ? renderContentMarkup(explanationMarkdown(partial, true)) : translate('生成中') + '…' }} />
  return { trigger, panel, preview, running, toggle, open }
}
