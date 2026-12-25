type Message = { role:string; content?:string|null }

export function currentInput(messages: Message[]) {
  for (let index = messages.length - 1; index > 0; index--) {
    const content = messages[index]?.content
    if (!content?.startsWith('{"current_input":')) continue
    const legacy = messages[0]?.content?.includes('following current_input')
    const input = messages[index + (legacy ? 1 : -1)]
    if (input?.role === 'user') return input.content ?? ''
  }
  return messages.filter(message => message.role === 'user').at(-1)?.content ?? ''
}
