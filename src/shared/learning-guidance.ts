export const helpModes = ['direct', 'explain', 'example', 'hint'] as const
export const helpPurposes = ['hint', 'example', 'solution', 'representation', 'transfer'] as const
export type HelpMode = typeof helpModes[number]
export type HelpPurpose = typeof helpPurposes[number]
export const materialHelpPurposes = ['explanation', 'source', 'representation'] as const
export type MaterialHelpPurpose = typeof materialHelpPurposes[number]
export type CandidatePurpose = HelpPurpose | MaterialHelpPurpose
export type MaterialPosition = { resource_id: string; version: string; start: number; end: number; pdf?: { page: number; derived_resource_id: string; derived_version: string } }
export type GuidanceSelection =
  | { kind: 'new'; mode: HelpMode; source?: MaterialPosition; question?: { view_id: string; revision: number; form_id: string } }
  | { kind: 'continue'; object_id: string; mode?: HelpMode; attempt?: 'chat' | 'transfer'; method?: string }
export type LearningHelpRequest =
  | { type: 'host.learning.page'; task_id: string; resource_id: string; version: string; page: number }
  | { type: 'host.learning.guidance'; task_id: string; object_id?: string }
  | { type: 'host.learning.help'; task_id: string; object_id: string; purpose: HelpPurpose; model_config_id: string }
  | { type: 'host.learning.stop'; task_id: string; object_id: string }
export type HelpStatus = 'missing' | 'preparing' | 'ready' | 'opened' | 'failed' | 'unavailable' | 'locked'
export type GuidanceState = { id: string; origin_request_id: string; mode: HelpMode; generation: number; source?: MaterialPosition;
  reply?: { message_id: string; text: string; fragment: boolean; sources: { key: string; label: string; page?: number }[] };
  help: Partial<Record<CandidatePurpose, { state: HelpStatus; candidate_id?: string; text?: string; preview?: string; sources?: { key: string; label: string; page?: number }[] }>> }
