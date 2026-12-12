import defaults from '../../shared/contracts/development-defaults.json'
import { diagnosticContext, inputDiagnostic, issue, schemaIssues, type InputDiagnostic, type InputIssue } from '../../shared/input-diagnostic'
import { ContractError } from '../../shared/validation'
import { ModelError } from '../model/adapter'
import { jsonIssue, jsonLocation } from '../model/json-diagnostic'
import { toolInputJsonDepth, type normalizeToolInputJson } from '../model/json-normalization'
import type { ValidateFunction } from 'ajv/dist/2020.js'
import type { ToolEvidence } from './tool-contract'

type Facts = Readonly<Record<string, string | number | boolean>>

/** Use only for facts the host has verified and can disclose to this work. */
export class ToolOutcomeError extends ContractError {
  constructor(code: string, message: string, suggestion: string, readonly details: Facts, diagnostic?: InputDiagnostic, readonly evidence?: ToolEvidence) {
    super(code, message, suggestion, diagnostic)
  }
}

export function toolExecutionFeedback(error: unknown, operationKey: string, mayWrite: boolean): {
  code: string; message: string; fields: { path: string; fix: string }[]; details?: Facts; diagnostic?: InputDiagnostic; suggestion?: string
} {
  if (error instanceof ModelError) return {
    code: error.code, message: `The model service used by this tool failed: ${error.code}.`,
    fields: [{ path: '/result', fix: 'Use an available alternative, or check the original operation before retrying a possible write.' }],
    ...(error.formatDiagnostic ? { diagnostic: error.formatDiagnostic } : {}),
    details: { operation_key: operationKey, provider_retryable: error.retryable },
  }
  if (!(error instanceof ContractError)) return {
    code: 'HARNESS_TOOL_FAILED', message: 'An unexpected host error interrupted the tool; there is no verified cause to correct in its arguments.',
    fields: [{ path: '/arguments', fix: mayWrite ? 'Check the original operation or read the current state before repeating a possible write.' : 'Use another authorized tool or tell the learner the read could not be completed.' }],
    details: { operation_key: operationKey },
  }
  const diagnostic = error.diagnostic
  const prefix = diagnostic?.layer === 'capability_input' ? '/arguments/arguments' : diagnostic?.layer === 'host_response' ? '/result' : '/arguments'
  return {
    code: error.code, message: error.message,
    fields: diagnostic?.issues.length ? diagnostic.issues.map(problem => ({ path: prefix + problem.path, fix: problem.fix }))
      : [{ path: '/arguments', fix: error.suggestion ?? error.message }],
    ...(error.suggestion ? { suggestion: error.suggestion } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    details: error instanceof ToolOutcomeError ? { operation_key: operationKey, ...error.details } : error.code === 'HARNESS_OPERATION_UNKNOWN' ? { operation_key: operationKey } : undefined,
  }
}

export function argumentJsonFeedback(name: string, raw: string, parsed: ReturnType<typeof normalizeToolInputJson>) {
  const path = '/arguments'
  const problem = parsed.kind === 'parsed'
    ? { ...issue('INVALID_TYPE', path, 'A JSON object', 'Send one JSON object with the named parameters.'), observed: Array.isArray(parsed.value) ? 'array' : parsed.value === null ? 'null' : typeof parsed.value }
    : parsed.kind === 'invalid_json' ? jsonIssue(raw, path, 'One valid JSON object', true)
    : parsed.kind === 'size_limit' ? issue('SIZE_LIMIT', path, `At most ${defaults.transport.rpc_message_bytes} UTF-8 bytes`, 'Split the input into smaller valid calls.')
    : { ...issue(parsed.kind === 'duplicate_key' ? 'DUPLICATE_KEY' : 'DEPTH_LIMIT', path,
      parsed.kind === 'duplicate_key' ? 'One occurrence of each object key' : `At most ${toolInputJsonDepth} JSON levels`,
      parsed.kind === 'duplicate_key' ? 'Remove the duplicate key at this location.' : 'Reduce nesting at this location.'),
      location: 'offset' in parsed ? jsonLocation(raw, parsed.offset) : undefined }
  return {
    message: 'The tool was not run because its arguments could not be read as one JSON object.',
    fields: [{ path, fix: problem.fix }],
    diagnostic: inputDiagnostic(diagnosticContext(name, 'tool_arguments', 'resubmit_tool_call'), [problem]),
  }
}

export function argumentSchemaDiagnostic(name: string, validator: ValidateFunction, input: unknown, hint?: InputIssue): InputDiagnostic {
  const errors = validator.errors ?? []
  const problems = schemaIssues(errors, { schema: validator.schema, input, path: path => '/arguments' + path })
  const issues = hint ? [hint, ...problems.filter(problem => problem.path !== hint.path)] : problems
  return inputDiagnostic(diagnosticContext(name, 'tool_arguments', 'resubmit_tool_call'), issues)
}

export function resultLimit(bytes: number, read: boolean) {
  return new ToolOutcomeError('HARNESS_TOOL_RESULT_LIMIT', `The tool result was ${bytes} UTF-8 bytes and exceeds the response limit.`,
    read ? 'Request a smaller page or narrower selection.' : 'The call may already have taken effect. Check its original operation or the current state before submitting another write.',
    { result_bytes: bytes, limit_bytes: defaults.read.content_response_bytes })
}
