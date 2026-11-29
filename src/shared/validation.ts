import Ajv2020, { type ErrorObject } from 'ajv/dist/2020.js'
import schema from './contracts/core.schema.json'
import type { Bundle, IpcRequest, ModelRequest } from './contracts.generated'
import { diagnosticMessage, inputDiagnostic, schemaIssues, type DiagnosticContext, type InputDiagnostic, type InputIssue } from './input-diagnostic'

const ajv = new Ajv2020({ allErrors: true, strict: false })
ajv.addSchema(schema)
export class ContractError extends Error {
  constructor(readonly code: string, message: string, readonly suggestion?: string, readonly diagnostic?: InputDiagnostic) { super(message) }
}
export function structuredError(code: string, context: DiagnosticContext, issues: readonly InputIssue[], message?: string): ContractError {
  const diagnostic = inputDiagnostic(context, issues)
  return new ContractError(code, message ?? diagnosticMessage(diagnostic), undefined, diagnostic)
}
export function assertContract<T>(definition: string, value: unknown, onInvalid?: ((issue: ErrorObject) => never) | DiagnosticContext): asserts value is T {
  const check = ajv.getSchema(`${schema.$id}#/$defs/${definition}`)!
  if (!check(value)) {
    if (typeof onInvalid === 'function' && check.errors?.[0]) onInvalid(check.errors[0])
    if (onInvalid && typeof onInvalid !== 'function') {
      throw structuredError('INVALID_REQUEST', onInvalid, schemaIssues(check.errors, { schema: check.schema, root: schema, input: value }))
    }
    throw new ContractError('INVALID_REQUEST', ajv.errorsText(check.errors))
  }
}
export const validateIpc = (value: unknown): IpcRequest => { assertContract<IpcRequest>('ipc_request', value); return value }
export const validateBundle = (value: unknown): Bundle => { assertContract<Bundle>('bundle', value); return value }
export const validateModel = (value: unknown): ModelRequest => { assertContract<ModelRequest>('model_request', value); return value }
