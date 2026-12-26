import type { ModelConfiguration } from './contracts.generated'

export type Thinking = NonNullable<ModelConfiguration['thinking_mode']>
export const thinkingLabel = (level: Thinking) => level === 'disabled' ? 'off' : level

export function thinkingLevels(protocol: ModelConfiguration['protocol'], current?: Thinking) {
  const ordered: Thinking[] = ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  if (current === 'enabled') ordered.splice(1, 0, current)
  return ordered.filter(level => {
    if (level === current) return true
    if (level === 'minimal' || level === 'xhigh') return protocol !== 'anthropic' && protocol !== 'ollama'
    return level !== 'max' || protocol !== 'ollama'
  })
}
