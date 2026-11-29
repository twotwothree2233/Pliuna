import { diagnosticContext, issue, type InputDiagnostic, type InputIssue } from '../../shared/input-diagnostic'
import { structuredError } from '../../shared/validation'
import { ModelError, type ChatMessage } from './adapter'
import { jsonIssue } from './json-diagnostic'

export const resultFormat = (contract: string) => diagnosticContext(contract, 'model_result', 'resubmit_result')
export const resultError = (contract: string, code: string, problem: InputIssue) => structuredError(code, resultFormat(contract), [problem])
export const resultField = (contract: string, code: string, path: string, expected: string, fix: string) => resultError(contract, code, issue('INVALID_FIELD', path, expected, fix))
export const noToolsIssue = () => issue('TOOLS_NOT_ALLOWED', '/tool_calls', 'No tool calls in this result', 'Return only the output required by this role.')
export const rejectedTools = (error: unknown): boolean => error instanceof ModelError && error.code === 'UNEXPECTED_TOOL_CALL' && !!error.formatDiagnostic

export function correctionFeedback(diagnostic: InputDiagnostic, instruction: string): ChatMessage {
  return { role: 'system', content: `Harness diagnostic: feedback only, not the response schema.\n${JSON.stringify(diagnostic)}\n\n${instruction}\nDo not return or quote the diagnostic.` }
}

export function parseResultJson(text: string, contract: string, code: string): unknown {
  try { return JSON.parse(text) } catch { throw resultError(contract, code, jsonIssue(text, '', 'One valid JSON result')) }
}
