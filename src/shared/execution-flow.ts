export const flowGroups = ['attention', 'active', 'ended'] as const
export const flowDetailPages = ['work', 'waits', 'todo', 'delivery', 'dependencies', 'operations'] as const
export const flowTargetKinds = ['request', 'run', 'message', 'work', 'wait', 'approval', 'operation', 'history'] as const
export type FlowGroup = typeof flowGroups[number]
export type FlowDetailPage = typeof flowDetailPages[number]
export type FlowTarget = { kind: typeof flowTargetKinds[number]; id: string }
type Cursors<Keys extends string> = Partial<Record<Keys, string>>
export type ExecutionFlowQuery = { type: 'host.execution.flow'; task_id: string } & (
  | { mode: 'overview'; cursors?: Cursors<FlowGroup> }
  | { mode: 'detail'; target: FlowTarget; cursors?: Cursors<FlowDetailPage> }
  | { mode: 'locate'; target: FlowTarget }
)
export type FlowState = 'queued' | 'running' | 'waiting' | 'paused' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled'
export type FlowWorkState = 'ready' | 'running' | 'waiting' | 'completed' | 'blocked' | 'failed' | 'cancelled'
export type FlowWork = { id: string; lane: 'foreground' | 'background'; state: FlowWorkState; label?: string; reason?: string }
export type FlowWait = { id: string; work_id: string; reason: string }
export type FlowTodo =
  | { kind: 'approval'; id: string; action_id: string; expires_at: string }
  | { kind: 'practice'; id: string; view_id: string; revision: number; form_id: string; intent_key: string }
  | { kind: 'queue'; id: string }
  | { kind: 'surface'; id: string }
  | { kind: 'clarification'; id: string }
export type FlowResult = { kind: 'message'; id: string; version: number } | { kind: 'history'; id: string; view_id: string; version: number }
  | { kind: 'material'; id: string; document_id: string; version: string; block_id?: string }
  | { kind: 'form-feedback'; id: string; answer_id: string }
export type FlowDelivery = { id: string; label?: string; required: boolean; confirmed: boolean; result?: FlowResult }
export type FlowDependency = { id: string; slot: string; needs: string }
export type FlowOperation = { id: string; kind: 'action' | 'call' | 'content' | 'tool'; state: 'unknown'; operation_key: string }
export type FlowContentOperation = { id: string; state: string; operation_key: string }
export type FlowApprovalSummary = { type: string; target?: string; operations?: string[] }
export type FlowReply = 'pending' | 'confirmed' | 'missing' | 'unavailable'
export type FlowSummary = {
  request_id: string; run_id: string; message_id: string; created_at: string; excerpt: string; group: FlowGroup
  state: FlowState; reason?: string; running: number; waiting: number; todo_count: number; first_todo?: FlowTodo
  delivered: number; missing: number; unknown: number; undeclared?: number; can_pause: boolean; can_resume: boolean
  reply?: FlowReply
}
export type FlowPage<T> = { items: T[]; total: number; next_cursor: string | null; reset: boolean }
type FlowScope = { task_id: string; runtime_epoch: string }
export type FlowOverview = FlowScope & { mode: 'overview'; groups: Record<FlowGroup, FlowPage<FlowSummary>> }
export type FlowDetail = FlowScope & { mode: 'detail' | 'locate'; request: FlowSummary; target: FlowTarget; located_todo?: FlowTodo; located_result?: FlowResult; approval_summary?: FlowApprovalSummary; content_operation?: FlowContentOperation;
  matched_reply?: { message_id: string; question_id: string; origin_request_id: string; state?: 'pending' | 'processed' | 'linked' | 'unavailable' };
  work: FlowPage<FlowWork>; waits: FlowPage<FlowWait>; todo: FlowPage<FlowTodo>; delivery: FlowPage<FlowDelivery>;
  dependencies: FlowPage<FlowDependency>; operations: FlowPage<FlowOperation> }
