export const skillBytes = 16 * 1024 * 1024
export const skillCount = 256
export type SkillRef = { id: string; revision: number }
export type SkillItem = SkillRef & { source: 'domain' | 'method' | 'user'; name: string; description: string; enabled: boolean; unavailable?: string }
export type SkillDetail = SkillItem & { instructions: string; package_id?: string; files?: string[]; next_offset?: number | null }
export type SkillPage = { catalog_revision: string; items: SkillItem[]; next_cursor: string | null }
type Mutation = { operation_id: string; workspace_generation: string }
export type SkillRequest =
  | { type: 'host.skills.list'; query?: string; source?: SkillItem['source']; cursor?: string }
  | { type: 'host.skills.get'; id: string; revision?: number; offset?: number }
  | Mutation & { type: 'host.skills.save'; id?: string; expected_revision?: number; name: string; description: string; instructions: string; package_id?: string; migrate?: true }
  | Mutation & { id: string; expected_revision: number } & ({ type: 'host.skills.set_enabled'; enabled: boolean } | { type: 'host.skills.delete' })

export const teachingMethods = [
  { name: 'socratic', description: '苏格拉底式提问', instructions: 'Guide me by asking one focused question at a time in my language. Start from what I already understand. Wait for my response before the next question. If I am stuck, give a small hint before revealing the answer.' },
  { name: 'feynman', description: '费曼学习法', instructions: 'Help me learn by teaching back. Ask me to explain the concept in everyday language. Identify gaps in my explanation with concrete counterexamples, then ask me to revise and check my understanding. Use my language.' },
]
export type SkillPreview = { id: string; source: string; files: string[] }
export type SkillTransfer = { type: 'host.skill.package'; id: string } & (
  | { action: 'chunk'; index: number; body: string }
  | { action: 'preview'; format: 'zip' | 'folder'; count: number }
  | { action: 'save' | 'discard' }
)
