import { expect, it } from 'vitest'
import Ajv2020 from 'ajv/dist/2020.js'
import { contractRepresentation, operationContract } from '../../src/runtime/model/operation-contracts'
import { staticDocument } from '../../src/runtime/exports/static-document'
import type { Bundle } from '../../src/shared/contracts.generated'
import { modelTools } from '../../src/runtime/model/tools'

it('exposes an exact discovery entry without expanding the constant tool schemas', () => {
  const description = modelTools.find(tool => tool.function.name === 'list')!.function.description
  expect(description).toContain('kind="object_type"')
  expect(description).toContain('contract_target')
  for (const tool of modelTools) {
    expect((tool.function.parameters as any).required.length).toBeLessThanOrEqual(2)
    expect(JSON.stringify(tool.function.parameters)).not.toMatch(/\$defs|oneOf|view_op|bundle/)
  }
})

it('discovers the resource bundle contract and validates nested references through its delivered schema', () => {
  const contract = operationContract('resource.create')!
  const guide = contractRepresentation(contract, {}) as { sections: { id: string; read: { kind: string; id: string; selection: { view: 'schema'; section: string } } }[] }
  const link = guide.sections.find(section => section.id === 'bundle.references')!.read
  expect(link).toEqual({ kind: 'object_type', id: 'resource.create', selection: { view: 'schema', section: 'bundle.references' } })

  const schema = contractRepresentation(contract, link.selection) as Record<string, unknown>
  const check = new Ajv2020({ strict: false, allErrors: true }).compile(schema)
  expect(check([{ name: 'source', target: { kind: 'resource', id: 'source-resource' } }])).toBe(true)
  expect(check([])).toBe(true)
  expect(check([{ kind: 'resource', id: 'source-resource', name: 'source.md' }])).toBe(false)
  expect(check.errors).toContainEqual(expect.objectContaining({ instancePath: '/0', keyword: 'required', params: { missingProperty: 'target' } }))

  expect(contractRepresentation(contract, { view: 'schema', section: 'bundle' })).toEqual(contractRepresentation(operationContract('surface.update')!, { view: 'schema', section: 'bundle' }))
})

it('exports the exact Surface contract example as classified learning, without omissions or active content', () => {
  const example = operationContract('surface.update')!.example as any
  const bundle: Bundle = JSON.parse(example.input_json).operations[0].bundle.bundle
  const result = staticDocument('Example delivery', [{ bundle, resolve() { throw Error('Example must not require resources') } }])
  expect(result.issues).toEqual([])
  expect(result.html).toContain('内容')
  expect(result.html).not.toContain('此区域未导出')
  expect(result.html).not.toMatch(/<script|<input|<button|<textarea|<iframe/)
})
