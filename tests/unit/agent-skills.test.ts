import { expect, test } from 'vitest'
import { parsePackage } from '../../src/runtime/skill-package'
import { builtInSkills, parseSkillFile, skillDraft, validateSkill } from '../../src/renderer/src/agent-skills'

test('deflated .skill archive validates CRC and rejects symbolic links', async () => {
  const archive = Buffer.from('UEsDBBQAAAAIAI+Ck10ZGnT1OAAAADsAAAANAAAAZGVtby9TS0lMTC5tZNPV1eXKS8xNtVKoyizQTUnNzedKSS1OLsosKMnMz7NSCEktLuHSBSoKKs1TgIgX6yempOgVVAIAUEsDBBQAAAAIAI+Ck10RTmOUHQAAABsAAAATAAAAZGVtby9zY3JpcHRzL2FkZC5weStKLS7NKVGwVUgsSi+OVsorzU1KLVKKVdBWMAQAUEsBAhQDFAAAAAgAj4KTXRkadPU4AAAAOwAAAA0AAAAAAAAAAAAAAIABAAAAAGRlbW8vU0tJTEwubWRQSwECFAMUAAAACACPgpNdEU5jlB0AAAAbAAAAEwAAAAAAAAAAAAAAgAFjAAAAZGVtby9zY3JpcHRzL2FkZC5weVBLBQYAAAAAAgACAHwAAACxAAAAAAA=', 'base64')
  const bundle = await parsePackage(archive, 'zip')
  expect(parseSkillFile(bundle.source).name).toBe('zip-demo')
  expect(bundle.files.get('scripts/add.py')?.toString()).toBe('result = args["number"] + 1')
  const header = archive.indexOf('PK\x01\x02')
  const corrupt = Buffer.from(archive)
  corrupt.writeUInt32LE(0, header + 16)
  await expect(parsePackage(corrupt, 'zip')).rejects.toThrow()
  archive.writeUInt16LE(0xa1ff, header + 40)
  await expect(parsePackage(archive, 'zip')).rejects.toThrow()
})

test('folder import limits files to one normalized skill root', async () => {
  const folder = (...paths: string[]) => parsePackage(Buffer.from(JSON.stringify(paths.map(path => ({ path, body: 'YQ==' })))), 'folder')
  expect([...(await folder('demo/SKILL.md', 'demo/scripts/test.py')).files.keys()]).toEqual(['SKILL.md', 'scripts/test.py'])
  for (const path of ['outside', 'demo/../secret', 'demo/.env', 'demo/scripts\\bad', 'demo/skill.md', 'demo/other/SKILL.md', '/absolute', 'demo/C:/test']) {
    await expect(folder('demo/SKILL.md', path)).rejects.toThrow()
  }
  await expect(folder('SKILL.md', 'assets/É', 'assets/e\u0301')).rejects.toThrow()
  await expect(parsePackage(Buffer.from('not a ZIP'), 'zip')).rejects.toThrow()
})

test('SKILL.md imports YAML descriptions and preserves the instruction body', () => {
  const skill = parseSkillFile('\uFEFF---\r\nname: read-text\r\ndescription: >-\r\n  Read\r\n  closely\r\n---\r\n# Start\r\n\r\nAsk why.\r\n')
  expect(skill).toEqual({ name: 'read-text', description: 'Read closely', instructions: '# Start\n\nAsk why.' })
  expect(skillDraft('/read-text How?', [skill])).toEqual({ skill, question: 'How?' })
  for (const text of ['/read-text', '/read-text/file', '/other Why?', 'One /read-text']) {
    expect(skillDraft(text, [skill])).toEqual({ skill: undefined, question: text })
  }
})

test('invalid metadata and reserved names cannot shadow Agent actions', () => {
  for (const name of ['model', 'attach', 'usage', 'skills', ...builtInSkills().map(item => item.name), 'a--b', '../path', '']) {
    expect(() => validateSkill({ name, description: 'test', instructions: 'test' })).toThrow()
  }
  for (const file of ['plain text', '---\nname: test\n---\nInstructions', '---\nname: test\ndescription: Test\n---\n  ', '---\nname: [test]\ndescription: Test\n---\nText']) {
    expect(() => parseSkillFile(file)).toThrow()
  }
})
