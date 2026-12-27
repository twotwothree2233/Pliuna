import { skillBytes, skillCount, type SkillPreview } from '../../shared/skill-package'
import { parseSkillFile } from './agent-skills'
import { hostRequest } from './host-request'
import { translate } from './i18n'

function base64(bytes: Uint8Array) {
  let raw = ''
  for (let start = 0; start < bytes.length; start += 8192) raw += String.fromCharCode(...bytes.subarray(start, start + 8192))
  return btoa(raw)
}

export async function importSkill(files: File[], folder: boolean) {
  if (files.length > skillCount || files.reduce((sum, file) => sum + file.size, 0) > skillBytes) throw Error(translate('技能包最多 256 个文件、16 MiB。'))
  const first = files[0]!
  if (!folder && /\.md$/i.test(first.name)) return parseSkillFile(await first.text(), true)
  const bytes = folder ? new TextEncoder().encode(JSON.stringify(await Promise.all(files.map(async file => ({
    path: file.webkitRelativePath, body: base64(new Uint8Array(await file.arrayBuffer()))
  }))))) : new Uint8Array(await first.arrayBuffer())
  const request = { type: 'host.skill.package', id: crypto.randomUUID() } as const
  try {
    let count = 0
    const step = 512 * 1024
    for (let start = 0; start < bytes.length; start += step) {
      await hostRequest({ ...request, action: 'chunk', index: count++, body: base64(bytes.subarray(start, start + step)) })
    }
    const preview = await hostRequest<SkillPreview>({ ...request, action: 'preview', format: folder ? 'folder' : 'zip', count })
    return { ...parseSkillFile(preview.source, true), bundle: { id: preview.id, files: preview.files, directory: preview.directory } }
  } catch (error) {
    void hostRequest({ ...request, action: 'discard' }).catch(() => {})
    if ((error as { code?: string }).code === 'INVALID_SKILL_PACKAGE') throw Error(translate('请检查技能包：只保留一个 SKILL.md，移除隐藏文件、链接及不安全路径，解压后不超过 16 MiB。'))
    throw error
  }
}
