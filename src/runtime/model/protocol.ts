import { createHash } from 'node:crypto'
import { modelTools } from './tools'
import approval from './prompts/approval-v0.1.txt?raw'
import schema from '../../shared/contracts/core.schema.json'
import defaults from '../../shared/contracts/development-defaults.json'

// Bump the adapter revision when its behavioral contract changes without schema changes.
const modelSchema = structuredClone(schema)
for (const request of modelSchema.$defs.ipc_request.oneOf) {
  if (request.properties?.type?.const === 'request.submit') Reflect.deleteProperty(request.properties, 'expected_thread')
}
export const modelProtocol = createHash('sha256').update(JSON.stringify({ adapter: 'chat-sse-export-selection-v8', evidence: 'request-evidence-v1', managed: 'managed-v1-open-markup-shadow-2', tools: modelTools, schema: modelSchema, defaults, approval })).digest('hex')
