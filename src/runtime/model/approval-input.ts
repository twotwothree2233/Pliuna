import { diagnosticContext, inputDiagnostic, issue, type ApprovalDecision, type InputDiagnostic } from '../../shared/input-diagnostic'
import { assertContract, ContractError } from '../../shared/validation'
import type { Completion } from './adapter'
import { jsonIssue } from './json-diagnostic'
import { noToolsIssue } from './result-input'

export const approvalFormatFailure = 'APPROVAL_EVALUATION_FORMAT_FAILED'
const format = diagnosticContext('approval_decision', 'model_result', 'reassess_bound_action')
export type ApprovalEvaluation = { decision: ApprovalDecision; reason: string }
const approvalFormatBytes = 16 * 1024

const diagnosticFor = (problems: InputDiagnostic['issues'], locked?: ApprovalDecision) => inputDiagnostic({ ...format, next_action: { ...format.next_action, ...(locked ? { locked_decision: locked } : {}) } }, problems)
const sizeDiagnostic = (problems: InputDiagnostic['issues'], locked?: ApprovalDecision) => inputDiagnostic({ ...format, next_action: { kind: 'stop', ...(locked ? { locked_decision: locked } : {}) } }, [issue('SIZE_LIMIT', '', `Approval JSON within ${approvalFormatBytes} bytes`, 'Keep only decision and a short reason.'), ...problems])
export function approvalToolsDiagnostic(text: string, locked?: ApprovalDecision): InputDiagnostic {
  return Buffer.byteLength(text) > approvalFormatBytes ? sizeDiagnostic([noToolsIssue()], locked) : diagnosticFor([noToolsIssue()], locked ?? approvalEnvelope(text, false).decision)
}
const whitespaceEnd = (text: string, start: number): number => {
  while (start < text.length && /[ \t\r\n]/.test(text[start]!)) start++
  return start
}

function stringEnd(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === '\\') index++
    else if (text[index] === '"') return index
  }
  return text.length
}

function jsonValue(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

function memberEnd(text: string, start: number): number | undefined {
  const valueStart = whitespaceEnd(text, start)
  const delimiters: string[] = []
  let boundary: number | undefined
  for (let index = valueStart; index < text.length; index++) {
    const char = text[index]
    if (char === '"') {
      if (!delimiters.length && index > valueStart) {
        if (index === boundary) return index
        if (boundary === undefined) {
          const token = text.slice(valueStart, index)
          if (jsonValue(token) !== undefined || /^[A-Za-z][A-Za-z0-9_]*[ \t\r\n]+$/.test(token)) return index
        }
      }
      const end = stringEnd(text, index)
      if (index === valueStart && end < text.length) boundary = whitespaceEnd(text, end + 1)
      index = end
    }
    else if (char === '{' || char === '[') delimiters.push(char === '{' ? '}' : ']')
    else if (!delimiters.length && (char === ',' || char === '}')) return index
    else if (char === '}' || char === ']') {
      if (delimiters.pop() !== char) return
      if (!delimiters.length && boundary === undefined && (text[valueStart] === '{' || text[valueStart] === '[')) boundary = whitespaceEnd(text, index + 1)
    } else if (char === ':' && !delimiters.length) return
  }
  return delimiters.length ? undefined : text.length
}

function approvalFields(text: string): { keys: string[]; decision?: ApprovalDecision } {
  const keys: string[] = []
  if (!text.startsWith('{')) return { keys }
  const decisions = new Set<ApprovalDecision>()
  const decision = () => decisions.size === 1 ? decisions.values().next().value : undefined
  const incomplete = (start: number) => {
    const possibleKeys = text.slice(start).matchAll(/(?=("(?:[^"\\\r\n]|\\.){1,48}")[ \t\r\n]*:)/g)
    for (const match of possibleKeys) if (jsonValue(match[1]!) === 'decision') return { keys }
    return { keys, decision: decision() }
  }
  let cursor = whitespaceEnd(text, 1)
  while (cursor < text.length && text[cursor] !== '}') {
    if (text[cursor] === ',') { cursor = whitespaceEnd(text, cursor + 1); continue }
    if (text[cursor] !== '"') return incomplete(cursor)
    const keyEnd = stringEnd(text, cursor) + 1
    const key = jsonValue(text.slice(cursor, keyEnd)), colon = whitespaceEnd(text, keyEnd)
    const hasColon = text[colon] === ':'
    if (typeof key !== 'string' || key === 'decision' && !hasColon) return incomplete(cursor)
    const end = memberEnd(text, hasColon ? colon + 1 : colon)
    if (end === undefined) return incomplete(cursor)
    keys.push(key)
    if (key === 'decision') {
      const value = jsonValue(text.slice(colon + 1, end))
      if (value === 'approve' || value === 'deny' || value === 'escalate') decisions.add(value)
    }
    cursor = text[end] === ',' ? whitespaceEnd(text, end + 1) : end
  }
  return incomplete(cursor + 1)
}

function approvalEnvelope(raw: string, oversized: boolean) {
  const parsedBare = jsonValue(raw)
  if (parsedBare !== undefined) return { tooLarge: false as const, parsed: parsedBare, wrapped: null, ...approvalFields(raw.trim()) }
  if (oversized) return { tooLarge: true as const, decision: undefined }
  const text = raw.trim()
  const wrapped = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text)
  return { tooLarge: false as const, parsed: wrapped ? jsonValue(wrapped[1]!) : undefined, wrapped, ...approvalFields((wrapped?.[1] ?? text).trim()) }
}

export function approvalInput(response: Completion, locked?: ApprovalDecision): ApprovalEvaluation | InputDiagnostic {
  if (response.calls.length) return approvalToolsDiagnostic(response.text, locked)
  const oversized = Buffer.byteLength(response.text) > approvalFormatBytes
  const envelope = approvalEnvelope(response.text, oversized)
  if (envelope.tooLarge) return sizeDiagnostic([], locked)
  const { keys, decision, parsed, wrapped } = envelope
  if (parsed === undefined) return diagnosticFor([jsonIssue(response.text, '', 'One bare approval JSON object')], locked ?? decision)
  const reject = (problems: InputDiagnostic['issues']) => oversized ? sizeDiagnostic(problems, locked ?? decision) : diagnosticFor(problems, locked ?? decision)
  if (locked && locked !== decision) return reject([issue('DECISION_CHANGED', '/decision', locked, 'Keep the original decision unchanged and correct only the format.')])
  if (keys.length !== new Set(keys).size) {
    return reject([issue('DUPLICATE_FIELDS', '', 'Unique top-level fields', 'Return decision and reason exactly once each.')])
  }
  try { assertContract<ApprovalEvaluation>('approval_decision', parsed, format) } catch (error) {
    if (error instanceof ContractError && error.diagnostic) return reject(error.diagnostic.issues)
    throw error
  }
  return wrapped ? diagnosticFor([issue('MARKDOWN_WRAPPER', '', 'Bare JSON without a code fence', 'Remove the Markdown fence and keep the JSON object.')], decision) : parsed
}
