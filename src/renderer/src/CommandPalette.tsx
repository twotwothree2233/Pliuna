import { useLayoutEffect, useState } from 'react'
import { AgentDialog } from './Dialog'
import { translate } from './i18n'
import { WorkspaceIcon } from './WorkspaceIcon'

type Command = { label: string; shortcut?: string; run(): void }
type CommandGroup = { heading: string; items: Command[] }

export function CommandPalette({ groups, close }: { groups: CommandGroup[]; close(): void }) {
  const [filter, setFilter] = useState('')
  const [highlight, setHighlight] = useState(0)
  const query = filter.trim().toLowerCase()
  const actions = groups.flatMap(({ heading, items }) => items
    .filter(action => action.label.toLowerCase().includes(query))
    .map(action => ({ ...action, heading })))
  const current = highlight < actions.length ? highlight : 0
  const selected = actions[current]
  const activeId = selected ? `shell-action-${current}` : undefined
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId, selected?.label, filter])
  function execute(action: Command) {
    close()
    action.run()
  }
  return <AgentDialog title={translate('命令面板')} close={close}>
    <div className="command-input"><WorkspaceIcon name="search" />
      <input type="search" placeholder={translate('搜索命令或任务…')} aria-label={translate('搜索命令或任务')}
        aria-controls="shell-results" aria-activedescendant={activeId} value={filter}
        onChange={event => { setFilter(event.target.value); setHighlight(0) }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !selected) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            setHighlight((current + (event.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length)
          } else if (event.key === 'Enter') {
            event.preventDefault()
            if (!event.repeat) execute(selected)
          }
        }} />
    </div>
    <div className="shell-commands" id="shell-results">
      {actions.map((action, index) => <div key={index}>
        {actions[index - 1]?.heading !== action.heading && <h3>{action.heading}</h3>}
        <button id={`shell-action-${index}`} aria-current={index === current} aria-label={action.label}
          onMouseMove={() => setHighlight(index)} onFocus={() => setHighlight(index)} onClick={() => execute(action)}>
          <span>{action.label}</span>{action.shortcut && <kbd>{action.shortcut}</kbd>}
        </button>
      </div>)}
      {!selected && <p role="status">{translate('没有匹配的任务或命令')}<br />{translate('试试更短的关键词，或搜索任务名称。')}</p>}
    </div>
    <footer className="command-footer"><kbd>↑↓</kbd>{translate('选择')}<kbd>Enter</kbd>{translate('执行')}<kbd>Esc</kbd>{translate('关闭')}</footer>
  </AgentDialog>
}
