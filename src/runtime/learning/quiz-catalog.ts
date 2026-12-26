import type { HarnessTool } from '../harness/model-turn'
import { available, registeredTool } from '../harness/tool-contract'
import type { ChatMessage, ToolDefinition } from '../model/adapter'
import { capacityPlan } from '../model/capacity'
import type { ModelConfiguration } from '../../shared/contracts.generated'
import { ContractError } from '../../shared/validation'

const selector = 'select_tools'
const core = new Set(['load_skill', 'activate_skill', 'list_user_skills', selector, 'read_learning_practice', 'create_quiz', 'read_work_history', 'finish_work'])
const sources = new Set(['list_request_materials', 'search_request_material', 'read_request_material'])

function selection(history: readonly ChatMessage[]): string[] {
  let calls = new Set<string>(), selected: string[] = []
  for (const message of history) {
    if (message.role === 'assistant') calls = new Set(message.tool_calls?.filter(call => call.function.name === selector).map(call => call.id))
    if (message.role !== 'tool' || !calls.has(message.tool_call_id!) || !message.content) continue
    const receipt = JSON.parse(message.content)
    if (receipt.status === 'ok' && Array.isArray(receipt.data?.names)) selected = receipt.data.names
  }
  return selected
}

export function quizCatalog(config: ModelConfiguration, order: (name: string) => number, tools: readonly HarnessTool[]) {
  const registered = new Map(tools.filter(entry => !entry.replayOnly).map(entry => [entry.definition.function.name, entry]))
  const tool: HarnessTool = {
    definition: { type: 'function', function: { name: selector, description: 'Show extra tool schemas next turn. Replaces previous selection; [] resets.',
      parameters: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' }, uniqueItems: true } }, required: ['names'], additionalProperties: false } } },
    interruptibleRead: true, refreshResult: true,
    run(input) {
      const names = input.names as string[]
      for (const name of names) {
        const entry = registered.get(name)
        if (!entry || !available(registeredTool(entry)) || entry.modelAvailable?.() === false)
          throw new ContractError('HARNESS_TOOL_UNAVAILABLE', 'Choose available tools or load the corresponding skill.')
      }
      return { names }
    },
  }
  function project(definitions: ToolDefinition[], history: readonly ChatMessage[]) {
    const all = definitions.filter(entry => entry.function.name !== selector)
    const selected = new Set(selection(history))
    const compact = capacityPlan(config, history.slice(), all).needsCompaction
    const visible = all.filter(({ function: { name } }) => core.has(name) || sources.has(name) || selected.has(name) || order(name) > 1 ||
      name === 'read_quiz' || !compact && (order(name) === 1 && !name.startsWith('update_') || name === 'publish_learning_material'))
    const hidden = all.filter(entry => !visible.includes(entry)).map(entry => entry.function.name)
    if (!hidden.length && !selected.size) return visible
    return [...visible, { type: 'function' as const, function: { ...tool.definition.function,
      description: `${tool.definition.function.description} Available: ${[...new Set([...hidden, ...selected])].join(', ')}` } }]
  }
  return { tool, project }
}
