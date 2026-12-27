import { FAILSAFE_SCHEMA, load } from 'js-yaml'
import type { SkillManifest } from './skill-package'

export const validSkillName = (name: unknown): name is string =>
  typeof name === 'string' && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)

export const validDescription = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && Array.from(value).length <= 1024

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function manifestFields(value: unknown): SkillManifest {
  if (!record(value) || !validSkillName(value.name)) throw Error('name')
  const manifest: SkillManifest = { name: value.name }
  for (const field of ['license', 'compatibility', 'allowed-tools'] as const) {
    const text = value[field]
    if (text === undefined) continue
    if (typeof text !== 'string' || !text.trim() || field === 'compatibility' && Array.from(text).length > 500) throw Error(field)
    manifest[field] = text
  }
  const metadata = value.metadata
  if (metadata !== undefined) {
    if (!record(metadata) || Object.values(metadata).some(entry => typeof entry !== 'string')) throw Error('metadata')
    manifest.metadata = metadata as Record<string, string>
  }
  return manifest
}

export function parseManifest(source: string) {
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'))
  if (!match) throw Error('SKILL.md')
  let data: unknown
  try { data = load(match[1]!, { schema: FAILSAFE_SCHEMA }) }
  catch { throw Error('YAML') }
  const manifest = manifestFields(data)
  if (!record(data) || !validDescription(data.description)) throw Error('description')
  return { manifest, name: manifest.name, description: data.description.trim(), instructions: match[2]!.trim() }
}
