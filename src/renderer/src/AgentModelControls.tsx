import { useEffect, useRef, useState } from 'react'
import { thinkingLabel, thinkingLevels, type Thinking } from '../../shared/thinking'
import type { Snapshot, ThreadContextView } from '../../shared/types'
import type { ModelOption, ModelState } from './ModelSettings'
import { hostRequest } from './host-request'
import { translate } from './i18n'
import { WorkspaceIcon } from './WorkspaceIcon'

type Panel = 'models' | 'thinking' | 'context'
const modelName = (model: ModelOption) => model.display_name || model.wire_model_id

export function contextRatio(usage?:ThreadContextView) {
  const tokens = usage?.projected.input_tokens, capacity = usage?.capacity_tokens
  if (tokens == null || !capacity || capacity <= 0) return { percent:0, ratio:'—' }
  const percent = 100 * tokens / capacity
  if (tokens > capacity) return { percent:100, ratio:translate('超出窗口') }
  const value = percent > 0 && percent < 1 ? '<1' : percent < 100 && percent >= 99.5 ? '>99' : Math.round(percent)
  return { percent, ratio:`${usage.projected.measurement === 'estimate' ? '≈' : ''}${value}%` }
}

export function ContextDetails({usage}:{usage?:ThreadContextView}) {
  const last = usage?.last_main
  const reported = usage?.projected.measurement === 'reported'
  const status = usage?.phase === 'compacting' ? translate('正在压缩上下文') : usage?.phase === 'empty' ? translate('空会话 · 基础开销')
    : usage?.change_reason === 'reclaim' ? translate('已回收上下文') : usage?.phase === 'running' ? translate('本轮请求中')
    : usage?.history.summarized_turns ? translate('历史已压缩') : undefined
  return <>
    <div>{reported ? translate('上次模型输入') : translate('会话上下文（预计）')}<b>{usage?.projected.input_tokens?.toLocaleString() ?? '—'}</b></div>
    <div>{translate('上下文窗口')}<b>{usage?.capacity_tokens?.toLocaleString() ?? '—'}</b></div>
    <div>{translate('剩余可输入')}<b>{usage?.projected.remaining_input_tokens?.toLocaleString() ?? '—'}</b></div>
    {!reported && last && <div className="context-last">{translate('上次模型输入')}<b>{last.measurement === 'estimate' && '≈'}{last.input_tokens?.toLocaleString() ?? '—'}</b></div>}
    {status && <small role="status">{status}</small>}
  </>
}

export function AgentModelControls({ models, channels, modelId, snapshot, select, manage, change, locked }: {
  models: ModelOption[]; channels: ModelState['channels']; modelId: string; snapshot?: Snapshot | null
  select(id: string): void; manage(): void; change(model: ModelOption, level: Thinking): void; locked: boolean
}) {
  const [panel, setPanel] = useState<Panel>()
  const root = useRef<HTMLDivElement>(null)
  const [usage, setUsage] = useState<ThreadContextView>()
  const [refresh, setRefresh] = useState(0)
  const model = models.find(item => item.id === modelId)
  const task = snapshot?.task.id, thread = snapshot?.agent_thread, epoch = snapshot?.runtime_epoch
  const workspace = snapshot?.workspace_generation, revision = model?.revision
  const position = JSON.stringify([snapshot?.harness?.cursor,snapshot?.record_total,snapshot?.history_reset,snapshot?.records.at(-1)?.id,snapshot?.task_archived])
  const level = model?.thinking_mode ?? 'disabled'
  const { percent,ratio } = contextRatio(usage)
  const names = { models: translate('切换模型'), thinking: translate('思考等级'), context: translate('上下文用量') }

  useEffect(() => {
    if (!task || !thread || !workspace || !epoch || !modelId || revision === undefined) return
    let current = true
    void hostRequest<ThreadContextView>({ type:'host.thread.context',task_id:task,thread_id:thread,model_id:modelId,
      model_revision:revision,workspace_generation:workspace,expected_epoch:epoch })
      .then(result => {
        if (current && result.task_id === task && result.thread_id === thread && result.workspace_generation === workspace &&
          result.model_id === modelId && result.model_revision === revision) setUsage(result)
      }).catch(() => { if (current) setUsage(undefined) })
    return () => { current = false }
  }, [task,thread,workspace,epoch,modelId,revision,position,refresh])

  useEffect(() => {
    if (!panel) return
    const outside = (event: Event) => { if (!root.current?.contains(event.target as Node)) setPanel(undefined) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [panel])

  function close() {
    root.current?.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus()
    setPanel(undefined)
  }
  function trigger(key: Panel, text: string) {
    return { 'aria-label': `${names[key]} · ${text}`, 'aria-expanded': panel === key,
      onClick: () => {
        if (key === 'context' && panel !== key) setRefresh(value => value + 1)
        setPanel(panel === key ? undefined : key)
      } }
  }
  return <div className="agent-model-controls" ref={root} onKeyDown={event => {
    if (!panel) return
    if (event.key === 'Escape') { event.stopPropagation(); close() }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const choices = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.agent-model-panel button:enabled'))
    if (!choices.length) return
    event.preventDefault()
    const index = choices.indexOf(document.activeElement as HTMLButtonElement)
    const next = index < 0 ? choices.find(button => button.getAttribute('aria-pressed') === 'true') ?? choices[0]
      : choices[(index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length]
    next?.focus()
  }}>
    <button type="button" className="agent-model-name" title={model && modelName(model)} disabled={locked}
      {...trigger('models', model ? modelName(model) : translate('添加模型'))}>
      <span>{model ? modelName(model) : translate('添加模型')}</span><WorkspaceIcon name="chevron" />
    </button>
    {model && <>
      <button type="button" disabled={locked || model.occupied} {...trigger('thinking', thinkingLabel(level))}>
        {thinkingLabel(level)}<WorkspaceIcon name="chevron" />
      </button>
      <button type="button" className="agent-context" data-phase={usage?.phase} {...trigger('context', ratio)}>
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" strokeWidth="2.5" aria-hidden="true">
          <circle cx="10" cy="10" r="8" stroke="currentColor" opacity=".25" />
          <circle cx="10" cy="10" r="8" stroke="var(--accentInk)" pathLength="100" strokeDasharray={`${Math.min(100, percent ?? 0)} 100`} transform="rotate(-90 10 10)" />
        </svg>{ratio}
      </button>
    </>}
    {panel && <div className="agent-model-panel" data-panel={panel} role="group" aria-label={names[panel]}>
      <strong>{names[panel]}</strong>
      {panel === 'models' && <>
        {models.map(item => <button type="button" key={item.id} aria-pressed={modelId === item.id} disabled={locked}
          onClick={() => { close(); select(item.id) }}>
          <span>{modelName(item)}<small>{channels?.find(channel => channel.id === item.channel_id)?.name ?? item.wire_model_id}</small></span>
          {modelId === item.id && <WorkspaceIcon name="check" />}
        </button>)}
        <button type="button" className="agent-model-manage" onClick={() => { close(); manage() }}><WorkspaceIcon name="settings" />{translate('管理模型')}</button>
      </>}
      {panel === 'thinking' && model && thinkingLevels(model.protocol, level).map(option =>
        <button type="button" key={option} aria-pressed={level === option} disabled={locked || model.occupied}
          onClick={() => { close(); if (model.thinking_mode !== option) change(model, option) }}>
          {thinkingLabel(option)}{level === option && <WorkspaceIcon name="check" />}
        </button>)}
      {panel === 'context' && <ContextDetails usage={usage} />}
    </div>}
  </div>
}
