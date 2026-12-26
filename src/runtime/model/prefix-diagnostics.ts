import { createHash } from 'node:crypto'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex')
type Message = { role: string; content?: unknown }
type Tool = { name?: string; function?: { name: string } }
const fields = ['notes', 'attachments', 'imports', 'selected_resources', 'selected_passage', 'selected_passages',
  'current_material', 'practice', 'delegable_grants', 'request_id', 'message_id', 'items', 'through_sequence']

function fieldHashes(text: string, section?: string) {
  if (!section) return []
  try {
    const value = JSON.parse(text)[section]
    return fields.map(field => digest(value?.[field]))
  } catch { return [] }
}

function snapshot(body: string) {
  const { model, messages, tools = [], system, reasoning_effort, thinking, output_config, ...settings } = JSON.parse(body)
  const sections = messages.map((message: Message) => {
    const text = typeof message.content === 'string' ? message.content : ''
    const section = ['delivery_context', 'conversation_index', 'current_input', 'referenced_message'].find(key => text.startsWith(`{"${key}":`))
    return { section: section ?? (['system', 'user', 'assistant', 'tool'].includes(message.role) ? message.role : 'other'),
      hash: digest(message), bytes: Buffer.byteLength(JSON.stringify(message)), fields: fieldHashes(text, section) }
  }) as { section: string; hash: string; bytes: number; fields: string[] }[]
  return { model: digest(model), effort: digest([reasoning_effort, thinking, output_config]), settings: digest(settings),
    system: digest([system, messages.filter((message: Message) => message.role === 'system')]), sections,
    tools: digest(tools), names: tools.map((tool: Tool) => digest(tool.function?.name ?? tool.name)) as string[] }
}

export class PrefixDiagnostics {
  private readonly snapshots = new Map<string,ReturnType<typeof snapshot>>()
  compare(body: string, partition = '') {
    const current = snapshot(body), previous = this.snapshots.get(partition)
    this.snapshots.delete(partition)
    this.snapshots.set(partition,current)
    if (this.snapshots.size > 32) this.snapshots.delete(this.snapshots.keys().next().value!)
    if (!previous) return { initial: true }
    let sharedMessages = 0
    while (sharedMessages < current.sections.length && current.sections[sharedMessages]!.hash === previous.sections[sharedMessages]?.hash) sharedMessages++
    const tools = previous.tools === current.tools ? 'same' : digest(previous.names) === digest(current.names) ? 'definition'
      : digest(previous.names.slice().sort()) === digest(current.names.slice().sort()) ? 'order' : 'membership'
    const before = previous.sections[sharedMessages], after = current.sections[sharedMessages]
    const changedFields = before && after && before.section === after.section && before.fields.length && after.fields.length
      ? fields.filter((_field, index) => before.fields[index] !== after.fields[index]) : []
    return { initial: false, modelChanged: current.model !== previous.model, effortChanged: current.effort !== previous.effort,
      changedFields, previousMessages:previous.sections.length, previousSection:before?.section,
      sharedMessageBodyBytes: current.sections.slice(0, sharedMessages).reduce((sum, section) => sum + section.bytes, 0),
      settingsChanged: current.settings !== previous.settings, systemChanged: current.system !== previous.system, tools, sharedMessages,
      firstDifference: sharedMessages === previous.sections.length ? sharedMessages === current.sections.length ? 'none' : 'append'
        : current.sections[sharedMessages]?.section ?? 'removed' }
  }
}
