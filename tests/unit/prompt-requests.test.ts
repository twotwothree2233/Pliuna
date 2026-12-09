import { expect, it } from 'vitest'
import { modelTools } from '../../src/runtime/model/tools'
import Ajv2020 from 'ajv/dist/2020.js'

it('keeps tool discovery examples executable under the current parameter contracts', () => {
  expect(modelTools.map(tool => tool.function.name)).toEqual(['list', 'read', 'write', 'call'])
  for (const tool of modelTools) {
    const example = JSON.parse(tool.function.description.split('示例：')[1]!)
    expect(new Ajv2020({ strict: false }).compile(tool.function.parameters as any)(example)).toBe(true)
  }
})
