import { parseManifest, validSkillName } from '../../shared/skill-manifest'
import { useCallback, useEffect, useRef, useState } from 'react'
import { teachingMethods, type SkillDetail, type SkillItem, type SkillPage, type SkillRef, type SkillManifest, type SkillRequest } from '../../shared/skill-package'
import { translate, useLanguage } from './i18n'
import { hostRequest } from './host-request'

export type AgentSkill = { name: string; display_name?: string; trigger?: SkillItem['trigger']; manifest?: SkillManifest; description: string; instructions: string; bundle?: { id: string; files: string[]; directory?: string }; item?: SkillItem }
export type SkillWrite = Extract<SkillRequest, { operation_id: string }>
type SkillRetry = { request: SkillWrite; draft?: AgentSkill; original?: AgentSkill; accepted: boolean }
export const skillsKey = 'pliuna.agent-skills.v1'
const reserved = new Set(['attach', 'model', 'usage', 'skills'])

export function builtInSkills(): AgentSkill[] {
  return teachingMethods.map(method => ({ ...method, description: translate(method.description) }))
}

export function validateSkill(value: unknown): AgentSkill {
  const { name, description, instructions, bundle } = (value ?? {}) as Partial<AgentSkill>
  if (!validSkillName(name)) throw Error(translate('技能名请使用小写英文、数字和连字符，最多 64 个字符。'))
  if (reserved.has(name) || builtInSkills().some(skill => skill.name === name)) throw Error(translate('此名称已由内置命令使用。'))
  if (typeof description !== 'string' || !description.trim() || typeof instructions !== 'string' || !instructions.trim()) throw Error(translate('请填写技能描述和指令。'))
  if (bundle && (!/^[a-f0-9-]{36}$/.test(bundle.id) || !Array.isArray(bundle.files) || !bundle.files.every(path => typeof path === 'string'))) throw Error(translate('技能包无效'))
  return { name, description: description.trim(), instructions: instructions.trim(), ...(bundle && { bundle }) }
}

export function parseSkillFile(source: string, preview = false): AgentSkill {
  let parsed: ReturnType<typeof parseManifest>
  try { parsed = parseManifest(source) }
  catch (error) {
    const field = (error as Error).message
    if (field === 'name') throw Error('name: ' + translate('技能名请使用小写英文、数字和连字符，最多 64 个字符。'))
    if (field === 'description') throw Error(translate('description 必须为 1–1024 个字符。'))
    if (field === 'compatibility') throw Error(translate('compatibility 必须为 1–500 个字符。'))
    if (field === 'metadata') throw Error(translate('metadata 必须为字符串键值映射。'))
    throw Error(translate('请修正 SKILL.md 中的 {0} 格式。', field))
  }
  return preview ? parsed : validateSkill(parsed)
}

const descriptions: Record<string, string> = {
  practice: '练习记录与出题', resources: '资料检索与引用', lecture: '讲义阅读与修订', mistakes: '错题分析',
  flashcards: '闪卡与复习', notes: '任务笔记', 'study-plan': '学习目标与计划', 'study-progress': '学习进度与统计',
}
const changed = 'pliuna.skills.changed'

export async function skillDetail({ id, revision }: SkillRef) {
  const request = { type: 'host.skills.get', id, revision } as const
  const detail = await hostRequest<SkillDetail>(request)
  while (detail.next_offset != null) {
    const page = await hostRequest<SkillDetail>({ ...request, offset: detail.next_offset })
    detail.instructions += page.instructions
    detail.description += page.description
    detail.next_offset = page.next_offset
  }
  return detail
}

async function migrate(workspace_generation: string) {
  const raw = localStorage.getItem(skillsKey)
  if (!raw) return []
  const owner = `${skillsKey}.owner`
  if (!localStorage.getItem(owner)) localStorage.setItem(owner, workspace_generation)
  if (localStorage.getItem(owner) !== workspace_generation) return []
  const records: unknown = JSON.parse(raw)
  if (!Array.isArray(records)) throw Error(translate('技能包无效'))
  const failed: string[] = [], retained: unknown[] = []
  for (const [index, record] of records.entries()) {
    const skill = record as AgentSkill
    try {
      const { name, description, instructions, bundle } = skill
      if (bundle !== undefined && !bundle?.id) throw Error()
      const ref = await hostRequest<SkillRef>({ type: 'host.skills.save', workspace_generation, operation_id: crypto.randomUUID(), migrate: true,
        name, description, instructions, ...(bundle && { package_id: bundle.id }) })
      const saved = await skillDetail(ref)
      if (saved.description !== description || saved.instructions !== instructions || (saved.package_id ?? undefined) !== bundle?.id) throw Error()
    } catch {
      failed.push(typeof skill?.name === 'string' ? skill.name : `#${index + 1}`)
      retained.push(record)
    }
  }
  if (localStorage.getItem(skillsKey) === raw) {
    if (!retained.length) localStorage.removeItem(skillsKey)
    else if (retained.length !== records.length) localStorage.setItem(skillsKey, JSON.stringify(retained))
  }
  return failed
}

export async function skillList() {
  const skills: AgentSkill[] = []
  let cursor: string | undefined
  do {
    const page: SkillPage = await hostRequest({ type: 'host.skills.list', ...(cursor && { cursor }) })
    for (const item of page.items) {
      const description = item.source === 'user' ? item.description : translate(descriptions[item.name] ?? item.description)
      skills.push({ name: item.name, display_name: item.display_name, trigger: item.trigger, description, instructions: '', item })
    }
    cursor = page.next_cursor ?? undefined
  } while (cursor)
  return skills
}

export function useSkills(generation?: string) {
  const language = useLanguage()
  const [retry, setSkillRetry] = useState<SkillRetry>()
  const sequence = useRef(0)
  const [warning, setWarning] = useState('')
  const [state, setState] = useState<{ generation: string; skills: AgentSkill[]; error?: string }>()
  const reloadSkills = useCallback(async () => {
    if (!generation) return
    const current = ++sequence.current
    try {
      const skills = await skillList()
      if (current === sequence.current) setState({ generation, skills })
    } catch (error) {
      if (current === sequence.current) setState(previous => ({ generation, skills: previous?.generation === generation ? previous.skills : [], error: String(error) }))
    }
  }, [generation, language])
  useEffect(() => {
    if (!generation) return
    let stopped = false
    setWarning('')
    void migrate(generation).then(failed => {
      if (!stopped && failed.length) setWarning(translate('未导入，请检查原技能或重新导入：{0}', failed.join(', ')))
    }).catch(() => { if (!stopped) setWarning(translate('技能包无效')) }).then(() => { if (!stopped) void reloadSkills() })
    const storage = (event: StorageEvent) => { if (event.key === changed) void reloadSkills() }
    window.addEventListener('storage', storage)
    window.addEventListener('focus', reloadSkills)
    return () => { stopped = true; sequence.current++; window.removeEventListener('storage', storage); window.removeEventListener('focus', reloadSkills) }
  }, [generation, reloadSkills])
  const active = state?.generation === generation ? state : undefined
  return { skills: active?.skills ?? [], skillError: active?.error, skillWarning: warning, skillsLoaded: !!active, reloadSkills,
    skillRetry: retry?.request.workspace_generation === generation ? retry : undefined, setSkillRetry,
    skillsChanged() {
      try { localStorage.setItem(changed, crypto.randomUUID()) } catch {}
      return reloadSkills()
    } }
}

export function skillDraft(value: string, skills: AgentSkill[]) {
  const prefix = /^\/([a-z0-9-]+)[ \t]/i.exec(value)
  const skill = prefix && skills.find(item => item.name === prefix[1]!.toLowerCase())
  return skill ? { skill, question: value.slice(prefix[0].length) } : { skill: undefined, question: value }
}
