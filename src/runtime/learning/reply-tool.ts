import type { HarnessTool } from '../harness/model-turn'
import { learningMarkdown } from './handout-markup'

export const learningDirectReply = 'deliver_learning_reply'
export const learningDirectReplyDefinition: HarnessTool['definition'] = { type: 'function', function: {
  name: learningDirectReply,
  description: 'Send the final chat answer or a clarification. Call alone when ready to reply. Use the publication tools for artifacts.',
  parameters: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', pattern: '\\S', description: learningMarkdown } } },
} }
