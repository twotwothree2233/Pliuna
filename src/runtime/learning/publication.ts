import type Database from 'better-sqlite3'
import type { Bundle } from '../../shared/contracts.generated'
import type { SourceRef } from '../../shared/types'
import { diagnosticContext, issue } from '../../shared/input-diagnostic'
import { ContractError, structuredError } from '../../shared/validation'
import type { HarnessKernel, HarnessRun, HarnessWork } from '../harness/kernel'
import type { HarnessTool } from '../harness/model-turn'
import { validateManagedBundleInput } from '../views/managed-bundle-input'
import core from '../../shared/contracts/core.schema.json'
import { renderInlineContentMarkup } from '../../shared/formatted-content'
import contentCss from '../../shared/formatted-content.css?inline'
import { handoutMarkup } from './handout-markup'

const publishTool = 'publish_learning_pages'
export const publishedPageReader = 'read_published_learning_page'
const diagnostic = diagnosticContext(publishTool, 'operation_input', 'resubmit_tool_call')
const compactDiagnostic = diagnosticContext(publishTool, 'operation_input', 'resubmit_tool_call')
const bad = (code: string, path: string, fix: string): never => { throw structuredError(code, diagnostic, [issue(code, path, 'Valid publication input', fix)]) }
// Reuse the host's common fields without sending the entire recursive contract
// on each turn. The host still checks the full schema and cross-field bindings.
const { bundle: bundleContract, state, local_schema, form, json_pointer, behavior } = core.$defs
const managedPageInput = { ...bundleContract, properties: {
  profile: bundleContract.properties.profile, html: bundleContract.properties.html, css: bundleContract.properties.css,
  state: { ...state, properties: { ...state.properties, schema: { type: 'object', required: ['type'], description: 'Object schemas require additionalProperties:false.', properties: {
    type: local_schema.properties.type,
  } }, initial: { type: 'object', description: 'Raw draft. Numeric fields begin as strings, such as "".' } } },
  forms: { type: 'array', items: { ...form, properties: { ...form.properties, fields: { ...form.properties.fields, items: json_pointer } } } },
  behaviors: { type: 'array', description: 'Input uses field and control; submit uses form_id.', items: { type: 'object', required: ['type', 'element_id'],
    properties: { type: { enum: behavior.oneOf.map(branch => branch.properties.type.const) }, element_id: { type: 'string' } } } },
  references: { type: 'array' },
  export: { type: 'array', description: 'Each fragment has its own id, category and source. For a blank exercise use category:learning and source:{type:element,element_id:<existing HTML id>}.' },
} }

function publicationValidation(error: unknown, path: string): never {
  if (error instanceof ContractError && !error.diagnostic) {
    switch (error.code) {
      case 'EXPORT_FRAGMENT_INVALID':
        if (error.message === 'Duplicate element ID') return bad(error.code, `${path}/html`, 'Use a unique id for every element in the HTML and SVG.')
        return bad(error.code, `${path}/export`, `${error.message}. Use unique fragment IDs and point each element export to an existing, distinct HTML id.`)
      case 'EXPORT_FRAGMENT_OVERLAP':
        return bad(error.code, `${path}/export`, 'Use one export root for the page or disjoint roots; do not nest exported elements.')
      case 'PERSONAL_BINDING_REQUIRED':
      case 'PERSONAL_BINDING_INVALID': {
        const fragment = /^export\[(\d+)\]\.(\w+): (.+)$/u.exec(error.message)
        return bad(error.code, fragment ? `${path}/export/${fragment[1]}/${fragment[2]}` : `${path}/export`, fragment?.[3] ?? error.message)
      }
      case 'UNSUPPORTED_BUNDLE': {
        const binding = /^behaviors\[(\d+)\] /u.exec(error.message)
        const initial = / at state\.initial(\/[^: ]*)?:/u.exec(error.message)
        return bad(error.code, binding ? `${path}/behaviors/${binding[1]}` : initial ? `${path}/state/initial${initial[1] ?? ''}` : path, error.message)
      }
    }
  }
  throw error
}

export type PageCandidate = { slot: string; bundle: Bundle; sources: SourceRef[] }
type PublishedView = { slot: string; view_id: string; view_revision: number; history_id: string }
export type PublishedLearningPages = { pages: PublishedView[]; surface_revision: number }
export type LearningPublicationHost = {
  check(task: string, bundle: Bundle): void
  read(bundleId: string): Bundle
  publish(run: HarnessRun, operation: string, expected: number, candidates: PageCandidate[], recheck: () => void,
    confirm: (pages: PublishedLearningPages) => void, signal: AbortSignal, direct?: boolean): PublishedLearningPages
}
export const deliveryKey = { type: 'string', pattern: '^[a-zA-Z0-9_/-]{1,100}$' }
export const artifactSlot = (key: unknown) => `artifact:${String(key)}`
const excerptPrefix = (text: string, length: number) => text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')

export function reconcileLearningPublication(db: Database.Database, run: HarnessRun, tool: string, operationKey: string): { confirmed: false; notDispatched: true } | { confirmed: true; result: unknown } | undefined {
  if (tool !== publishTool) return
  const action = db.prepare(`SELECT state,result,result_json FROM actions WHERE task_id=? AND json_extract(source_json,'$.type')='learning.publication'
    AND json_extract(source_json,'$.harness.run_id')=? AND json_extract(source_json,'$.harness.operation_key')=?`).get(run.taskId, run.id, operationKey) as { state: string; result: string; result_json: string } | undefined
  if (!action) return { confirmed: false, notDispatched: true }
  if (action.result === 'success') return { confirmed: true, result: JSON.parse(action.result_json).learning }
  if (action.state === 'ended' && ['not_executed', 'failure', 'cancelled'].includes(action.result)) {
    const error = action.result_json && JSON.parse(action.result_json)
    if (error?.code && error.message) throw new ContractError(error.code, error.message, error.suggestion, error.diagnostic)
    throw new ContractError('LEARNING_PUBLICATION_INTERRUPTED', 'The original action did not publish a page. Recheck the slots before a new submission.')
  }
  throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'Query the original page publication before taking any further action.')
}

type LearningContent = { slot: string; title: string; body_markdown?: string; paragraphs?: string[]; question?: string; source_keys?: string[] }
const normalizeSourceKeys = (keys: readonly string[]) => [...new Set(keys.map(key => key.startsWith('[[') ? key.slice(2, -2) : key))]
const htmlText = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
function contentBundle({ title, body_markdown, paragraphs = [], question }: LearningContent, pageIndex: number): Bundle {
  const response = { type: 'string' as const, minLength: 1 }
  const heading = `<h1>${htmlText(title)}</h1>`
  const invalidMath = (field: string, formula: string, reason: string): never => {
    const code = 'LEARNING_MATH_INVALID'
    throw structuredError(code, compactDiagnostic, [issue(code, `/pages/${pageIndex}/${field}`, 'Valid TeX in a Markdown math span or block',
      `Correct ${JSON.stringify(formula.trim().slice(0, 120))}: ${reason.slice(0, 160)}. Then resubmit the same page.`)])
  }
  const body = handoutMarkup(body_markdown, paragraphs, invalidMath)
  const prompt = question === undefined ? undefined : renderInlineContentMarkup(question, {
    invalidMath: (formula, reason) => invalidMath('question', formula, reason),
  })
  return {
    profile: 'managed-v1', css: contentCss, references: [],
    html: `<article id="learning-content" class="formatted-content">${question === undefined ? `<header>${heading}</header>` : heading}${body}${prompt === undefined ? '' : `<label for="exercise-response">${prompt}</label><textarea id="exercise-response"></textarea><button type="button" id="exercise-submit">提交练习</button>`}</article>`,
    state: { schema: { type: 'object', additionalProperties: false, properties: question === undefined ? {} : { response }, ...(question === undefined ? {} : { required: ['response'] }) },
      initial: question === undefined ? {} : { response: '' }, compatibility_version: 'learning-content-v1' },
    forms: question === undefined ? [] : [{ id: 'exercise', fields: ['/response'] }],
    behaviors: question === undefined ? [] : [{ type: 'input', element_id: 'exercise-response', field: '/response', control: 'textarea' },
      { type: 'submit', element_id: 'exercise-submit', form_id: 'exercise' }],
    export: [{ id: 'learning-content', category: 'learning', source: { type: 'element', element_id: 'learning-content' } }],
  }
}

/** Shares the managed view commit path without planning or binding source quotas. */
export function workspacePageTools(args: {
  allowFinalPage?: boolean
  db: Database.Database; kernel: HarnessKernel; run: HarnessRun; work: HarnessWork; host: LearningPublicationHost;
  sourceRefs(): ReadonlyMap<string, SourceRef>; checkSources(sources: SourceRef[]): void;
  availableResource(id: string): boolean;
}): HarnessTool[] {
  const { db, kernel, run, work, host } = args, task = run.taskId
  const key = (operation: string) => `${work.id}:${operation}`
  const source_keys = { type: 'array', uniqueItems: true, items: { type: 'string', pattern: '^(?:S[0-9]+\\.[0-9]+|\\[\\[S[0-9]+\\.[0-9]+\\]\\])$' } }
  const text = { type: 'string', pattern: '\\S' }
  const checkResources = (bundle: Bundle) => {
    for (const ref of bundle.references) if (ref.target.kind !== 'resource' || !args.availableResource(ref.target.id))
      throw new ContractError('CONTENT_ACCESS_DENIED', 'The page uses a resource outside the current material grants.')
  }
  const commitment = (slot: unknown) => {
    const id = artifactSlot(slot), receipt = kernel.delivery(run, id)
    const page = receipt && db.prepare(`SELECT id,view_id,view_revision,bundle_resource_id,evidence_snapshot_json FROM view_history
      WHERE task_id=? AND id=? AND view_revision=?`).get(task, receipt.businessRef, receipt.businessVersion) as
      { id: string; view_id: string; view_revision: number; bundle_resource_id: string; evidence_snapshot_json: string } | undefined
    if (!page) throw new ContractError('LEARNING_PAGE_NOT_PUBLISHED', 'Choose a confirmed page key.')
    args.checkSources(JSON.parse(page.evidence_snapshot_json).learning_sources ?? [])
    const bundle = host.read(page.bundle_resource_id)
    checkResources(bundle)
    if (bundle.export.some(fragment => ['answer', 'feedback', 'mixed_personal'].includes(fragment.category)))
      throw new ContractError('CONTENT_ACCESS_DENIED', 'Personal results cannot be read through this tool.')
    return { ...page, bundle }
  }
  const validatePages = (output: unknown) => {
    for (const page of (output as PublishedLearningPages | undefined)?.pages ?? []) {
      const live = commitment(page.slot)
      if (live.id !== page.history_id || live.view_revision !== page.view_revision) throw new ContractError('LEARNING_PAGE_NOT_PUBLISHED', 'The saved publication is no longer available.')
    }
  }
  const tool = (name: string, description: string, properties: object, required: string[]): HarnessTool['definition'] => ({ type: 'function',
    function: { name, description, parameters: { type: 'object', additionalProperties: false, properties, required } } })
  const commitTool: HarnessTool = {
    definition: tool('declare_learning_deliveries', 'Optionally record or revise unconfirmed deliverables and their explicit dependencies. This does not publish anything.', {
      items: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false, required: ['key', 'required'],
        properties: { key: deliveryKey, required: { type: 'boolean' }, needs: { type: 'array', items: deliveryKey, uniqueItems: true } } } },
    }, ['items']),
    refreshResult: true,
    reconcile: operation => {
      const saved = kernel.binding(run, `artifact-commitments:${key(operation)}`)
      return saved ? { confirmed: true, result: saved } : { confirmed: false }
    },
    run: (input, _signal, scope) => kernel.bind(run, `artifact-commitments:${key(scope.operationKey)}`, () => {
      scope.valid()
      const items = input.items as { key: string; required: boolean; needs?: string[] }[]
      if (new Set(items.map(item => item.key)).size !== items.length) throw new ContractError('HARNESS_DELIVERY_INVALID', 'Use each commitment key once.')
      kernel.declareDelivery(run, work, items.map(item => ({ ...item, key: artifactSlot(item.key), needs: item.needs?.map(artifactSlot) })), true)
      return { keys: items.map(item => item.key) }
    }),
  }
  return [commitTool, {
    definition: tool(publishTool, args.allowFinalPage
      ? 'Publish independent pages atomically. For static pages use slot, title and body_markdown. When publication completes the request, call alone with after=finish. Otherwise continue.'
      : 'Publish independent managed pages in one transaction. Choose stable page keys.', {
      expected_surface_revision: { type: 'integer', minimum: 0 }, pages: { type: 'array', minItems: 1, items: { oneOf: [
        { type: 'object', additionalProperties: false, required: ['slot', 'bundle'], properties: { slot: deliveryKey, bundle: managedPageInput, source_keys } },
        { type: 'object', additionalProperties: false, required: ['slot', 'title'], anyOf: [{ required: ['body_markdown'] }, { required: ['question'] }],
          properties: { slot: deliveryKey, title: text, body_markdown: text, question: text, source_keys } },
      ] } },
    }, ['pages']),
    refreshResult: true,
    contract: { version: args.allowFinalPage ? 2 : 1, effect: 'content-write', delivery: { location: 'Each independent page opens from its own page entry, outside the learning material directory.',
      ...(args.allowFinalPage ? { finishOnlyAlone: true as const } : { receiptOnly: true as const }) },
      evidence: value => ({ state: 'confirmed', results: (value as PublishedLearningPages).pages.map(page => ({
      kind: 'content-page', id: page.history_id, version: page.view_revision, locator: page.view_id,
    })) }) },
    reconcile: operation => reconcileLearningPublication(db, run, publishTool, key(operation)) ?? { confirmed: false },
    validateReplay: (_input, output) => validatePages(output),
    run(input, signal, scope) {
      scope.valid()
      const current = db.prepare('SELECT revision FROM surfaces WHERE task_id=?').pluck().get(task) as number
      if (input.expected_surface_revision !== undefined && input.expected_surface_revision !== current)
        throw structuredError('VERSION_CONFLICT', diagnostic, [{ ...issue('VERSION_CONFLICT', '/expected_surface_revision', `Current layout revision ${current}`,
          'No page was published by this call. If the page is still needed, use the current revision or omit this optional parameter.'), observed: Number(input.expected_surface_revision),
          repair: { op: 'replace', value: current } }])
      const raw = input.pages as (LearningContent & { bundle?: unknown })[], refs = args.sourceRefs()
      if (new Set(raw.map(item => item.slot)).size !== raw.length) bad('LEARNING_PUBLICATION_SLOT', '/pages', 'Use unique page keys.')
      const pages = raw.map((item, index): PageCandidate => {
        if (kernel.delivery(run, artifactSlot(item.slot))) bad('LEARNING_PUBLICATION_SLOT', `/pages/${index}/slot`, 'This page is already confirmed.')
        const sources = normalizeSourceKeys(item.source_keys ?? []).map(ref => refs.get(ref) ?? bad('LEARNING_SOURCE_UNAVAILABLE', `/pages/${index}/source_keys`, 'Read the intended source or omit that citation.'))
        const path = `/pages/${index}/bundle`
        try {
          const bundle = validateManagedBundleInput(item.bundle ?? contentBundle(item, index), { ...diagnostic, path: pointer => path + pointer })
          checkResources(bundle)
          host.check(task, bundle)
          return { slot: item.slot, bundle, sources }
        } catch (error) { return publicationValidation(error, path) }
      })
      const attempt = scope.attemptId
      if (!attempt) throw new ContractError('HARNESS_LEASE_EXPIRED', 'Publication requires a live attempt.')
      const eligible = (id?: string) => scope.valid(id)
      const candidates = db.transaction(() => {
        kernel.declareDelivery(run, work, pages.filter(page => !kernel.hasDeliverySlot(run, artifactSlot(page.slot)))
          .map(page => ({ key: artifactSlot(page.slot), required: false })))
        return pages.map(page => kernel.candidate(run, work, artifactSlot(page.slot), attempt, page, eligible))
      }).immediate()
      return host.publish(run, key(scope.operationKey), Number(input.expected_surface_revision ?? current), pages,
        () => { eligible(); args.checkSources(pages.flatMap(page => page.sources)); for (const page of pages) checkResources(page.bundle) }, result => {
          for (const [index, candidate] of candidates.entries()) {
            const page = result.pages[index]!
            kernel.confirm(run, work, candidate, eligible, () => ({ ref: page.history_id, version: page.view_revision,
              result: { kind: 'content-page', id: page.history_id, version: page.view_revision, locator: page.view_id } }))
          }
        }, signal, true)
    },
  }, {
    definition: tool(publishedPageReader, 'Read a confirmed page of this request by key. Continue using next_offset.', { slot: deliveryKey, offset: { type: 'integer', minimum: 0 } }, ['slot']),
    interruptibleRead: true, refreshResult: true,
    validateReplay: input => { commitment(input.slot) },
    run: (input, _signal, scope) => {
      scope.valid()
      const page = commitment(input.slot), offset = Number(input.offset ?? 0)
      if (offset > page.bundle.html.length) throw new ContractError('LEARNING_PAGE_RANGE', 'Use the returned next_offset.')
      const html = excerptPrefix(page.bundle.html.slice(offset), 4000), end = offset + html.length
      return { slot: input.slot, history_id: page.id, view_id: page.view_id, view_revision: page.view_revision, html,
        next_offset: end < page.bundle.html.length ? end : null }
    },
  }]
}
