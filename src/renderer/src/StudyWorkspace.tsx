import { translate } from './i18n'
import { createContext, Fragment, useContext, useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import type { LearningFragment } from '../../shared/learning-presentation'
import type { HostCapabilities } from '../../shared/types'
import { WorkspaceIcon, type WorkspaceGlyph } from './WorkspaceIcon'
import { skillDraft, type useSkills } from './agent-skills'
import { useSubmissionWorkspace } from './submission-workspace'

export type AgentCommand = { name: string; label: string; icon: WorkspaceGlyph; skill?: boolean; run(): void }

export interface StudyDocument {
  target?: import('../../shared/study-home').StudyTarget
  taskId: string
  title: string
  section?: string
  progress?: { completed: number; total: number }
  fragment: LearningFragment
  historical: boolean
}

export const StudyContext = createContext<{
  insertNote?(task: string, markdown: string): boolean
  saveReply(message: { id: string; text: string }): void
  taskNotes(task: import('../../shared/types').TaskListItem): void
  commands: AgentCommand[]
  suggestions: HTMLDivElement | null
  setSuggestions(node: HTMLDivElement | null): void
  capabilities?: HostCapabilities
  page: string
  taskTitle: string
  document?: StudyDocument
  publish(value?: StudyDocument): void
  learn(): void
  ask(): void
} & ReturnType<typeof useSkills> | null>(null)

export function StudyContextBar() {
  const study = useContext(StudyContext)
  if (!study) return null
  const reading = study.page === translate("讲义") && study.document
  return <div className="study-context"><span>{translate("正在看")}</span><b>{study.page === translate("资料") ? translate("资料库") : study.page}</b>
    <span>{reading ? [reading.title, reading.section].filter(Boolean).join(' · ') : study.page === translate("概览") ? translate("今天的学习计划") : study.taskTitle}</span>
  </div>
}

export function isAgentCommand(text: string) {
  return /^\/[\p{L}\p{N}_-]*$/u.test(text)
}

export function useAgentDraft(value: string) {
  const study = useContext(StudyContext)
  const { selectedSkill, selectSkill } = useSubmissionWorkspace()
  const skills = study?.skills.filter(({ item }) => item?.enabled && !item.unavailable && item.trigger !== 'auto') ?? []
  const draft = skillDraft(value, selectedSkill ? [selectedSkill, ...skills] : skills)
  const ref = draft.skill?.item
  const stale = !!ref && !skills.some(({ item }) => item?.id === ref.id && item.revision === ref.revision)
  return { ...draft, skills, stale, selectedSkill, selectSkill }
}

export function AgentInput({ value, change, attach, onKeyDown, onCommandChange, ...props }: Omit<ComponentProps<'textarea'>, 'value'> & {
  value: string; change(text: string): void; attach?(): void; onCommandChange(open: boolean): void
}) {
  const study = useContext(StudyContext)
  const [focused, setFocused] = useState(false)
  const { skill, question, skills, stale, selectedSkill, selectSkill } = useAgentDraft(value)
  useLayoutEffect(() => {
    if (skill !== selectedSkill) selectSkill?.(skill)
  }, [skill, selectedSkill, selectSkill])
  const input = useRef<HTMLTextAreaElement | null>(null)
  const restoreCaret = useRef<number | null>(null)
  const [caret, setCaret] = useState<number | null>(null)
  const [highlight, setHighlight] = useState(0)
  const id = useId(), list = useRef<HTMLDivElement>(null)
  const end = caret ?? question.length
  const before = question.slice(0, end)
  const start = before.lastIndexOf('/')
  const prefix = before.slice(0, start)
  const token = before.slice(start)
  const candidate = focused && !props.disabled && start >= 0 && isAgentCommand(token)
    && !/[:/]$|(?:https?:\/\/|www\.)\S*$|\/[^\s/]+$/i.test(prefix)
  const query = token.slice(1).toLowerCase()
  const commands: AgentCommand[] = []
  if (candidate) {
    if (attach) commands.push({ name: 'attach', label: translate('引用资料'), icon: 'doc', run: attach })
    commands.push(...study?.commands ?? [])
    for (const item of skills) if (query || item.item?.source !== 'domain') commands.push({ name: item.name, label: [item.display_name, item.description].filter(Boolean).join(' · '), skill: true, icon: 'sparkle', run: () => replaceCommand('', item) })
  }
  const matches = commands.filter(item => item.name.includes(query) || item.label.toLowerCase().includes(query))
    .sort((left, right) => Number(right.name === query) - Number(left.name === query) || Number(right.name.startsWith(query)) - Number(left.name.startsWith(query)))
  const index = highlight < matches.length ? highlight : 0
  const selected = matches[index]
  const open = candidate && (matches.length > 0 || isAgentCommand(question))
  useLayoutEffect(() => { onCommandChange(open) }, [open, onCommandChange])
  const reloadSkills = study?.reloadSkills
  useLayoutEffect(() => { if (candidate) void reloadSkills?.() }, [candidate, reloadSkills])
  useLayoutEffect(() => {
    if (restoreCaret.current === null) return
    input.current?.setSelectionRange(restoreCaret.current, restoreCaret.current)
    restoreCaret.current = null
  }, [value, caret])
  useLayoutEffect(() => {
    const menu = list.current, option = menu?.querySelector<HTMLElement>('[aria-selected=true]')
    if (!menu || !option) return
    if (option.offsetTop < menu.scrollTop) menu.scrollTop = option.offsetTop
    else if (option.offsetTop + option.offsetHeight > menu.scrollTop + menu.clientHeight) menu.scrollTop = option.offsetTop + option.offsetHeight - menu.clientHeight
  }, [open, index, value])
  function replaceCommand(replacement: string, nextSkill = skill) {
    if (nextSkill !== skill) selectSkill?.(nextSkill)
    const position = start + replacement.length
    restoreCaret.current = position
    setCaret(position); setHighlight(0)
    change((nextSkill ? `/${nextSkill.name} ` : '') + prefix + replacement + question.slice(end))
  }
  function execute(command: AgentCommand) {
    if (!command.skill) replaceCommand('')
    command.run()
  }
  return <>
    {stale && <span role="alert">{translate('技能已变更或不可用，请重新选择后发送。')}</span>}
    {skill && <button className="agent-skill-chip" type="button" disabled={props.disabled} title={skill.description} aria-label={translate('移除技能 /{0}', skill.name)} onClick={() => change(question)}>
      <WorkspaceIcon name="sparkle" /><b>{skill.display_name ?? `/${skill.name}`}</b> ×
    </button>}
    {open && <div className="agent-commands" onMouseDown={event => event.preventDefault()}>
      <div ref={list} id={id} role="listbox" aria-label={translate('命令')}>
        {matches.length > 0 && !query && <div className="agent-command-label" aria-hidden="true">Agent</div>}
        {matches.map((command, position) => <Fragment key={command.name}>
          {!query && command.skill && !matches[position - 1]?.skill && <div className="agent-command-label" aria-hidden="true">Skills</div>}
          <button type="button" tabIndex={-1} role="option" id={`${id}-${command.name}`}
          data-skill={command.skill} title={command.label} aria-selected={position === index} onMouseMove={() => setHighlight(position)} onClick={() => execute(command)}>
          <WorkspaceIcon name={command.icon} /><b>/{command.name}</b><span>{command.label}</span>
        </button></Fragment>)}
      </div>
      {!matches.length && <p role="status">{translate('没有匹配的命令')}</p>}
      <footer><kbd>↑↓</kbd>{translate('选择')}<kbd>Tab</kbd>{translate('补全')}<kbd>Enter</kbd>{translate('执行')}<kbd>Esc</kbd>{translate('关闭')}</footer>
    </div>}
    <textarea {...props} value={question} aria-autocomplete="list" aria-controls={open ? id : undefined}
      aria-activedescendant={open && selected ? `${id}-${selected.name}` : undefined}
      onChange={event => {
        setHighlight(0); setCaret(event.currentTarget.selectionStart)
        change(skill ? `/${skill.name} ${event.currentTarget.value}` : event.currentTarget.value)
      }} onFocus={event => { input.current = event.currentTarget; setFocused(true); setCaret(event.currentTarget.selectionStart) }} onBlur={() => setFocused(false)}
      onSelect={event => {
        const { selectionStart, selectionEnd } = event.currentTarget
        setCaret(selectionStart === selectionEnd ? selectionStart : 0)
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (skill && event.key === 'Backspace' && !question) { event.preventDefault(); change(''); return }
        if (!open || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return onKeyDown?.(event)
        if (!['ArrowUp','ArrowDown','Enter','Escape','Tab'].includes(event.key) || event.key === 'Tab' && !selected) return
        event.preventDefault(); event.stopPropagation()
        if (event.key === 'Escape') replaceCommand('')
        else if (selected) {
          if (event.key === 'Enter') { if (!event.repeat) execute(selected) }
          else if (event.key === 'Tab') replaceCommand('/' + selected.name)
          else setHighlight((index + (event.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length)
        }
      }} />
  </>
}

export function StudyPrompts({ text, change, disabled, starter }: {
  text: string; change(value: string): void; disabled: boolean; starter: boolean
}) {
  const study = useContext(StudyContext)
  if (!study) return null
  const subject = study.page === translate("资料") ? translate("所选资料") : study.document?.section || study.document?.title || study.taskTitle
  const suggestions = starter && !text && study.suggestions
  const choices = study.page === translate('概览') ? [translate('帮我安排今天剩下的学习时间'), translate('这周哪一块掌握得最差？'), translate('把昨天错的题再出一遍')]
    : study.page === translate('资料') ? [translate('总结绑定的资料'), translate('哪份资料讲得最清楚？'), translate('把资料整理成笔记')]
    : [translate('练习'), translate('错题本'), translate('闪卡')].includes(study.page) ? [translate('换个记法帮我记住这张卡'), translate('我的错题有什么共同点？'), translate('围绕当前主题再出三道题')]
    : [translate('请解释：'), translate('请根据以下内容出两道练习题：'), translate('请用一段话总结：')].map(prompt => prompt + subject)
  return <>
    {suggestions && createPortal(<div className="study-starters" aria-label={translate("提问建议")}>
      {choices.map((choice, index) => <button type="button" key={choice} disabled={disabled} onClick={() => change(choice)}>
        <WorkspaceIcon name={index === 1 ? 'cards' : index === 2 ? 'doc' : 'sparkle'} />{choice}
      </button>)}
    </div>, suggestions)}
  </>
}
