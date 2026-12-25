import { translate } from './i18n'
import { createContext, useContext, type ReactNode } from 'react'
import { WorkspaceIcon } from './WorkspaceIcon'

type PaneSide = 'left' | 'right'
export interface WorkspaceHandle { showContent(): void; showAgent(): void }
interface LayoutControls {
  narrow: boolean
  contentVisible: boolean
  visible(side: PaneSide): boolean
  toggle(side: PaneSide): void
}
export const LayoutContext = createContext<LayoutControls | null>(null)
function useLayoutControls() { const controls = useContext(LayoutContext); if (!controls) throw new Error('Workspace controls require a layout provider'); return controls }
export function useWorkspaceContentVisible() { return useLayoutControls().contentVisible }
export function useAgentVisible() { return useLayoutControls().visible('right') }
const paneName = () => ({ left: translate("任务栏"), right: translate("Agent 栏") })

export function PaneToggle({ side, pending = 0, collapseOnly = false }: { side: PaneSide; pending?: number; collapseOnly?: boolean }) {
  const layout = useLayoutControls(), visible = layout.visible(side)
  if (collapseOnly && !visible) return null
  const title = `${visible ? translate("收起") : translate("打开")}${paneName()[side]}`
  return <button className="pane-toggle" id={`toggle-${side}`} aria-label={title} aria-expanded={visible} aria-controls={`pane-${side}`} title={title} onClick={() => layout.toggle(side)}><WorkspaceIcon name="panel" />{!visible && pending > 0 && <span className="pane-pending" aria-label={translate("{0} 项待审批", pending)}>{pending}</span>}</button>
}
export interface WorkspaceProps { sidebar(active: boolean): ReactNode; content: ReactNode; agent: ReactNode; footer: ReactNode; children?: ReactNode; taskInert: boolean; agentPending?: number }
