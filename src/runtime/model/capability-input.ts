import Ajv2020 from 'ajv/dist/2020.js'
import { diagnosticContext, issue, schemaIssues } from '../../shared/input-diagnostic'
import { structuredError } from '../../shared/validation'

const ajv = new Ajv2020({ allErrors: true, strict: false })
export const capabilityFormat = (capability: string) => diagnosticContext(capability, 'capability_input', 'resubmit_tool_call')

export function capabilityInputError(capability: string, code: string, path: string, expected: string, fix: string, problem = 'INVALID_FIELD') {
  return structuredError(code, capabilityFormat(capability), [issue(problem, path, expected, fix)])
}

export function capabilityValidator<T>(capability: string, code: string, schema: object): (input: unknown) => T {
  const check = ajv.compile(schema)
  return input => {
    if (!check(input)) throw structuredError(code, capabilityFormat(capability), schemaIssues(check.errors, { schema, input }))
    return input as T
  }
}
