import type Database from 'better-sqlite3'
import type { DeliverySlot, HarnessRun } from '../harness/kernel'
import type { HarnessTool } from '../harness/model-turn'
import { ContractError, structuredError } from '../../shared/validation'
import { diagnosticContext, issue } from '../../shared/input-diagnostic'
import defaults from '../../shared/contracts/development-defaults.json'
import type { ConversationBinding } from '../runner/conversation'
import { learningMarkdown } from './handout-markup'
import { tutoringReplySlot } from './harness-variant'

export type LearningPage = Readonly<{ slot: string; kind: 'page' | 'exercise'; resourceIds: readonly string[] }>
export type LearningPublication = Readonly<{ pages: readonly LearningPage[]; atomic: boolean; custom_bundle?: boolean; summary?: { points: number | null } }>
export const learningRouteKey = 'learning-delivery-route'
export const learningPlanTool = 'plan_learning_delivery'
export const learningDirectReply = 'deliver_learning_reply'
export type LearningEditTarget = { document_id: string; version: string; block_ids: string[] }
export type LearningEdit = { documentId: string; version: string; targets: string[]; scope: string[]; material?: true }
export type LearningRoute = { operation: string } & (
  { mode: 'dialogue' } | { mode: 'edit'; edit: LearningEdit } |
  { mode: 'material'; title: string; units: string[] } |
  { mode: 'publication'; plan: LearningPublication; originalRequestId?: string } | { mode: 'blocked'; reason: string }
)

const diagnostic = diagnosticContext(learningPlanTool, 'operation_input', 'resubmit_tool_call')
const bad = (path: string, fix: string, code = 'LEARNING_DELIVERY_PLAN_INVALID'): never =>
  { throw structuredError(code, diagnostic, [issue(code, path, 'Valid learning delivery plan', fix)]) }

function pageSlot(index: number): string {
  let label = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(97 + (n - 1) % 26) + label
  return `page/${label}`
}

const positive = { type: 'integer', minimum: 1 }
const materialKey = { type: 'string', pattern: '^M[1-9][0-9]*$' }
export const learningPlanDefinition = (canEdit: boolean, workspace?: 'material' | 'sidebar', focused = false): HarnessTool['definition'] => ({ type: 'function', function: {
  name: learningPlanTool, description: workspace
    ? `Call alone. Choose dialogue for a follow-up that does not need a material edit.${canEdit ? ` Choose edit if the learner’s request calls for changing existing material. Use exact IDs from the content tools.${focused ? ' Omit edit_target only to edit the referenced paragraph.' : ''}` : ''} To deliver an answer or ask a question now, use deliver_learning_reply.`
    : `Call alone. Choose publication for new artifacts, retry_previous for a failed publication, or dialogue to continue with extra tools.${canEdit ? ' Choose edit for a requested change to identified blocks.' : ''} No artifact body.`,
  parameters: { type: 'object', additionalProperties: false, required: ['mode'], properties: {
    mode: { enum: ['dialogue', ...(!workspace ? ['publication', 'retry_previous'] : []), ...(canEdit ? ['edit'] : [])] },
    ...(!workspace ? {
    groups: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false, required: ['kind'], properties: {
      kind: { enum: ['page', 'exercise'] },
      page_count: { ...positive, description: 'Independent artifacts. Omit for one.' },
      one_page_per_material: { type: 'boolean', description: 'One independent artifact per material.' },
      material_keys: { type: 'array', uniqueItems: true, items: materialKey, description: 'Relevant sources; omit for all current attachments or use [] for none.' },
    } } },
    atomic: { type: 'boolean', description: 'True if all requested pages must become visible together.' },
    custom_bundle: { type: 'boolean', description: 'Set true only when the request needs custom HTML/SVG layout or controls beyond a standard answer form. Markdown, formulas and a submittable answer use the standard tools.' },
    summary: { type: 'object', additionalProperties: false, description: 'Include for a requested chat recap after publication. Omit for a publication-only request. Use {} if no point count is given.', properties: { points: positive } },
    } : {}),
    ...(canEdit ? { edit_target: { type: 'object', additionalProperties: false, required: ['document_id', 'version', 'block_ids'], properties: {
      document_id: { type: 'string', minLength: 1 }, version: { type: 'string', minLength: 1 },
      block_ids: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 1 }, description: 'Exact block IDs from the content tools. Include an insertion or move destination parent if needed. Ask if the intended target is unclear.' },
    } } } : {}),
  } },
} })

export function validatePlanMode(input: Readonly<Record<string, unknown>>, focused = false): void {
  if (input.mode === 'publication' && !input.groups) bad('/groups', 'Specify the artifacts to publish.')
  if (input.mode !== 'publication') for (const field of ['groups', 'atomic', 'custom_bundle', 'summary']) {
    if (field in input) bad(`/${field}`, 'Use this field only for publication.')
  }
  if (input.mode === 'edit' && !input.edit_target && !focused) bad('/edit_target', 'Provide the document, version and exact target blocks.')
  if (input.mode !== 'edit' && 'edit_target' in input) bad('/edit_target', 'Use this field only for an edit.')
}

export const learningDirectReplyDefinition: HarnessTool['definition'] = { type: 'function', function: {
  name: learningDirectReply,
  description: 'Send the final chat answer or a clarification. Call alone when ready to reply. Use the publication tools for artifacts.',
  parameters: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', pattern: '\\S', description: learningMarkdown } } },
} }

type PublicationInput = { groups: { kind: LearningPage['kind']; page_count?: number; one_page_per_material?: boolean; material_keys?: string[] }[]; atomic?: boolean; custom_bundle?: boolean; summary?: { points?: number } }
export function learningPublication(input: Readonly<Record<string, unknown>>, selected: readonly string[], resourceFor: (key: string) => string | undefined): LearningPublication {
  const { groups, atomic, custom_bundle, summary } = input as PublicationInput
  const pages: LearningPage[] = []
  for (const [index, group] of groups.entries()) {
    const path = `/groups/${index}`
    const materialIds = group.material_keys?.map(key => resourceFor(key) ?? bad(`${path}/material_keys`, `Choose an available source instead of ${key}.`)) ?? selected
    if (group.one_page_per_material && (!materialIds.length || group.page_count !== undefined && group.page_count !== materialIds.length))
      bad(path, 'For one page per material, use at least one material and omit page_count or match the material count.')
    const count = group.one_page_per_material ? materialIds.length : group.page_count ?? 1
    if (!Number.isSafeInteger(count) || (pages.length + count) * '"page/a",'.length >= defaults.transport.rpc_message_bytes)
      bad(`${path}/page_count`, 'The requested page list must fit the local transport.', 'INPUT_TOO_LARGE')
    for (let item = 0; item < count; item++) pages.push({ slot: pageSlot(pages.length), kind: group.kind, resourceIds: group.one_page_per_material ? [materialIds[item]!] : materialIds })
  }
  if (summary?.points !== undefined && !Number.isSafeInteger(summary.points)) bad('/summary/points', 'Use a positive integer for the point count.')
  return { pages, atomic: atomic ?? false, custom_bundle: custom_bundle ?? false, ...(summary ? { summary: { points: summary.points ?? null } } : {}) }
}

export function previousLearningPublication(db: Database.Database, run: HarnessRun, conversation: ConversationBinding):
  { runId: string; requestId: string; plan: LearningPublication; originalRequestId: string; state: string; reason: string | null } | undefined {
  const previous = db.prepare(`SELECT h.id, h.request_id, h.state, h.reason, route.body_json route, old.body_json old FROM harness_runs h
    JOIN records r ON r.task_id=h.task_id AND r.id=h.input_record_id
    LEFT JOIN harness_bindings route ON route.run_id=h.id AND route.binding_key=?
    LEFT JOIN harness_bindings old ON old.run_id=h.id AND old.binding_key='learning-publication'
    WHERE h.task_id=? AND r.sequence<=? AND h.engine='harness'
      AND (json_extract(route.body_json,'$.mode')='publication' OR route.body_json IS NULL AND json_type(old.body_json)='object')
    ORDER BY r.sequence DESC LIMIT 1`).get(learningRouteKey, run.taskId, conversation.through_sequence) as
    { id: string; request_id: string; state: string; reason: string | null; route: string | null; old: string | null } | undefined
  if (!previous) return
  const route = previous.route === null ? undefined : JSON.parse(previous.route) as LearningRoute
  const plan = route?.mode === 'publication' ? route.plan : !route && previous.old !== null ? JSON.parse(previous.old) as LearningPublication | null : null
  if (plan) return { runId: previous.id, requestId: previous.request_id, plan, originalRequestId: route?.mode === 'publication' ? route.originalRequestId ?? previous.request_id : previous.request_id, state: previous.state, reason: previous.reason }
}

export function retryLearningPublication(db: Database.Database, run: HarnessRun, previous: ReturnType<typeof previousLearningPublication>) {
  if (!previous) return bad('/mode', 'No previous publication plan is attached to this turn. Ask the learner to clarify or submit a new publication plan.', 'LEARNING_RETRY_UNAVAILABLE')
  const current = db.prepare('SELECT state,reason FROM harness_runs WHERE id=? AND task_id=?').get(previous.runId, run.taskId) as { state: string; reason: string | null } | undefined
  if (!current) return bad('/mode', 'The previous publication is no longer available.', 'LEARNING_RETRY_UNAVAILABLE')
  if (db.prepare("SELECT 1 FROM harness_delivery_receipts WHERE run_id=? AND slot_key LIKE 'page/%'").get(previous.runId))
    return bad('/mode', '原任务已有页面发布。请指明要补做的页面。', 'LEARNING_RETRY_ALREADY_PUBLISHED')
  if (['queued', 'running', 'waiting'].includes(current.state))
    return bad('/mode', '原任务仍在执行。请查看原任务的状态。', 'LEARNING_RETRY_IN_PROGRESS')
  if (current.reason === 'HARNESS_OPERATION_UNKNOWN' || db.prepare(`SELECT 1 FROM actions WHERE task_id=?
    AND json_extract(source_json,'$.type')='learning.publication' AND json_extract(source_json,'$.harness.run_id')=?
    AND (state!='ended' OR result IS NULL OR result NOT IN ('failure','not_executed','cancelled'))`).get(run.taskId, previous.runId))
    return bad('/mode', '原任务的发布结果待核对。请先检查原任务。', 'LEARNING_RETRY_UNRESOLVED')
  const other = db.prepare(`SELECT max(h.state IN ('queued','running','waiting')) live, max(h.reason='HARNESS_OPERATION_UNKNOWN') unresolved,
    max(EXISTS (SELECT 1 FROM harness_delivery_receipts d WHERE d.run_id=h.id AND d.slot_key LIKE 'page/%')) published
    FROM harness_runs h JOIN harness_bindings b ON b.run_id=h.id AND b.binding_key=?
    WHERE h.task_id=? AND h.id NOT IN (?,?) AND json_extract(b.body_json,'$.originalRequestId')=?`)
    .get(learningRouteKey, run.taskId, run.id, previous.runId, previous.originalRequestId) as { live: number; unresolved: number; published: number }
  if (other?.published) return bad('/mode', '该任务已通过另一次重试发布。', 'LEARNING_RETRY_ALREADY_PUBLISHED')
  if (other.unresolved) return bad('/mode', '另一次重试仍待核对。', 'LEARNING_RETRY_UNRESOLVED')
  if (other.live) return bad('/mode', '已有同一发布任务的重试正在执行。', 'LEARNING_RETRY_IN_PROGRESS')
  return previous
}

export function learningDelivery(plan?: LearningPublication): DeliverySlot[] {
  if (!plan) return [{ key: tutoringReplySlot, required: true }]
  return [...plan.pages.map(page => ({ key: page.slot, required: true })), {
    key: plan.summary ? 'summary' : tutoringReplySlot, required: !!plan.summary, needs: plan.pages.map(page => page.slot),
  }]
}
