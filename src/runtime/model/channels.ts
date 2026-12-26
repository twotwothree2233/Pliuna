export interface ModelChannel {
  protocol?: import('../../shared/contracts.generated').ModelConfiguration['protocol']
  id: string
  name: string
  base_url: string
  compatibility_profile: 'chat-max-tokens' | 'chat-max-completion-tokens'
}
export type CapabilityReport = { stream: boolean; tools: boolean | null; structured_output: boolean | null; tested_at: string; errors: Partial<Record<'stream' | 'tools' | 'structured_output', string>> }
export interface SavedChannel extends ModelChannel { key: string | null; revision: number }
export interface ChannelEntry extends SavedChannel { remembered: boolean }
