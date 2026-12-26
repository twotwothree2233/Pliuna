import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import type { MaterialExercise, MaterialQuestion } from '../../shared/learning-presentation'
import type { BankEntry, BankPage, BankRequest } from '../../shared/learning-practice'
import { ContractError } from '../../shared/validation'
import type { HarnessTool, ToolScope } from '../harness/model-turn'
import type { ToolInput } from '../harness/tool-contract'
import { publicExercise } from './presentation'
import { sections } from './practice-tool'
import { materialReleaseSql, materialVersionSql } from './material-publication'

type Kind = 'question' | 'quiz'
type Ref = { id: string; revision: number }
type Row = Ref & { kind: Kind; body: string; document: string | null; removed: number }
type Publication = { document: string; receipt: string; version?: string | number }
type Quiz = { title: string; questions: (Ref & { block_id?: string })[] }
type Effect = <Result>(scope: ToolScope, apply: () => Result) => Result
const id = { type: 'string', minLength: 1, maxLength: 200 }
const revision = { type: 'integer', minimum: 1 }
const text = { type: 'string', pattern: '\\S', maxLength: 20000 }
const label = { ...text, maxLength: 180 }
const object = (properties: object, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const ref = { id, revision }
const item = object({ label, question: text, choices: { type: 'array', items: label, minItems: 2, maxItems: 8, uniqueItems: true },
  correct_choice: { type: 'integer', minimum: 0, maximum: 7 }, solution: text }, ['label', 'question', 'choices', 'correct_choice'])
const inlineQuestion = { ...item, required: ['question', 'choices', 'correct_choice'] }
const quizParameters = (target: object, question: typeof item) => object({ ...target, title: label,
  questions: { type: 'array', minItems: 1, items: { oneOf: [object(ref), question] } },
  based_on: { type: 'array', items: { enum: sections }, uniqueItems: true } }, [...Object.keys(target), 'title', 'questions'])
const unavailable = (): never => { throw new ContractError('PRACTICE_NOT_FOUND', 'Select an available object in this task.') }
const conflict = (): never => { throw new ContractError('REVISION_CONFLICT', 'Read the current revision before editing.') }

export function validateQuizQuestion(body: MaterialExercise) {
  const choices = body.choices?.map(choice => choice.trim())
  if (!body.question.trim() || !body.label.trim() || !choices || choices.some(choice => !choice) || new Set(choices).size !== choices.length ||
    body.correct_choice === undefined || !choices[body.correct_choice] || body.reveal !== 'after_submit')
    throw new ContractError('PRACTICE_INVALID_QUESTION', 'Use distinct nonempty choices, a valid correct_choice and reveal after_submit.')
}

export class PracticeBank {
  constructor(private db: Database.Database, private readSource: (task: string, source: MaterialQuestion) => MaterialExercise) {
    db.exec(`CREATE TABLE IF NOT EXISTS practice_versions (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
      body TEXT NOT NULL, document TEXT, removed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(task_id,kind,id,revision), UNIQUE(task_id,document));
      CREATE TABLE IF NOT EXISTS practice_deletions (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
      token TEXT NOT NULL UNIQUE, PRIMARY KEY(task_id,kind,id,revision));`)
  }

  owns(task: string, document: string) {
    return !!this.db.prepare('SELECT 1 FROM practice_versions WHERE task_id=? AND document=?').get(task, document)
  }

  confirmedQuiz(task: string, run: string, work: string) {
    return !!this.db.prepare(`SELECT 1 FROM harness_delivery_receipts receipt
      JOIN harness_candidates candidate ON candidate.id=receipt.candidate_id
      JOIN practice_versions quiz ON quiz.task_id=? AND quiz.document=json_extract(receipt.result_ref,'$.id')
      WHERE receipt.run_id=? AND candidate.work_id=? AND receipt.slot_key='material/'||quiz.document
      AND quiz.kind='quiz' AND quiz.removed=0 AND json_array_length(quiz.body,'$.questions')>0 LIMIT 1`).get(task, run, work)
  }

  private *legacy(task: string, kind: Kind, document?: string) {
    const rows = this.db.prepare(`SELECT release.document_id,release.title,version.body FROM learning_material_releases release
      JOIN harness_content_heads head USING(task_id,document_id) JOIN harness_content_versions version USING(task_id,document_id,version)
      WHERE release.task_id=@task AND (@document IS NULL OR release.document_id=@document)
      AND NOT EXISTS (SELECT 1 FROM practice_versions bank WHERE bank.task_id=release.task_id AND bank.document=release.document_id)
      AND ${materialReleaseSql('release')} AND ${materialVersionSql('release.task_id', 'release.document_id', 'head.version')}
      ORDER BY release.rowid DESC`).iterate({ task, document: document ?? null }) as Iterable<{ document_id: string; title: string; body: string }>
    for (const row of rows) {
      const questions = []
      const snapshot = JSON.parse(row.body)
      for (const block of snapshot.blocks) {
        if (block.kind !== 'exercise' || block.parentId !== snapshot.rootId) continue
        const source = { document_id: row.document_id, block_id: block.id, question_revision: block.revision }
        try {
          const body = publicExercise(this.readSource(task, source))
          const question = { id: `legacy:${row.document_id}:${block.id}`, revision: block.revision, source, ...body }
          if (kind === 'question') yield { ...question, title: body.question, document: row.document_id, token: null }
          questions.push(question)
          if (!document && kind === 'quiz') break
        } catch (error) { if (!(error instanceof ContractError)) throw error }
      }
      if (kind === 'quiz' && questions.length) yield { id: `legacy:${row.document_id}`, revision: 1, version: snapshot.version, title: row.title, document: row.document_id, token: null, questions }
    }
  }

  private get(task: string, kind: Kind, key: string, version?: number): Row {
    const row = this.db.prepare(`SELECT * FROM practice_versions WHERE task_id=? AND kind=? AND id=? AND (? IS NULL OR revision=?) ORDER BY revision DESC LIMIT 1`)
      .get(task, kind, key, version ?? null, version ?? null) as Row | undefined
    return row && !row.removed ? row : unavailable()
  }

  private current(task: string, kind: Kind, input: ToolInput) {
    const row = this.get(task, kind, String(input.id))
    return row.revision === input.revision ? row : conflict()
  }

  private save(task: string, kind: Kind, body: MaterialExercise | Quiz | { source: MaterialQuestion }, previous?: Row, document?: string): Ref {
    const key = previous?.id ?? randomUUID(), next = (previous?.revision ?? 0) + 1
    this.db.prepare('INSERT INTO practice_versions(task_id,kind,id,revision,body,document) VALUES (?,?,?,?,?,?)')
      .run(task, kind, key, next, JSON.stringify(body), document ?? null)
    if (previous) this.db.prepare('DELETE FROM practice_deletions WHERE task_id=? AND kind=? AND id=?').run(task, kind, key)
    return { id: key, revision: next }
  }

  private resolve(task: string, row: Row): MaterialExercise {
    const body = JSON.parse(row.body)
    return body.source ? this.readSource(task, body.source) : body
  }

  private question(task: string, value: Ref | MaterialExercise) {
    if ('id' in value) {
      const row = this.get(task, 'question', value.id, value.revision)
      return { ref: value, body: this.resolve(task, row) }
    }
    const body: MaterialExercise = { ...value, kind: 'exercise', reveal: 'after_submit' }
    validateQuizQuestion(body)
    return { ref: this.save(task, 'question', body), body }
  }

  record(task: string, title: string, document: string, blocks: { body: { kind: string } }[]) {
    const refs = blocks.flatMap(({ body }, index) => {
      if (body.kind !== 'exercise') return []
      const block_id = `block-${index + 1}`
      return [{ ...this.save(task, 'question', { source: { document_id: document, block_id, question_revision: 1 } }), block_id }]
    })
    return this.save(task, 'quiz', { title, questions: refs }, undefined, document)
  }

  directory(task: string, kind: Kind, cursor: number): BankPage {
    const rows = this.db.prepare(`SELECT entry.id,entry.revision,entry.document,entry.body,request.token FROM practice_versions entry
      LEFT JOIN practice_deletions request USING(task_id,kind,id,revision)
      WHERE entry.task_id=? AND entry.kind=? AND entry.removed=0 AND NOT EXISTS (SELECT 1 FROM practice_versions newer
        WHERE newer.task_id=entry.task_id AND newer.kind=entry.kind AND newer.id=entry.id AND newer.revision>entry.revision)
      ORDER BY request.token IS NOT NULL DESC,entry.rowid DESC LIMIT 11 OFFSET ?`).all(task, kind, cursor) as (Row & { token: string | null })[]
    const items: BankEntry[] = rows.slice(0, 10).flatMap(row => {
      try {
        const question = kind === 'question' ? this.resolve(task, row) : undefined
        const title = question ? question.question : JSON.parse(row.body).title
        return [{ id: row.id, revision: row.revision, title: String(title), document: row.document, token: row.token, choices: question?.choices }]
      } catch (error) { if (!(error instanceof ContractError)) throw error; return [] }
    })
    let more = rows.length > 10
    if (!more) {
      const count = rows.length ? cursor + rows.length : Number(this.db.prepare('SELECT count(DISTINCT id) FROM practice_versions WHERE task_id=? AND kind=? AND removed=0').pluck().get(task, kind))
      let skip = cursor - count
      let remaining = 10 - rows.length
      for (const entry of this.legacy(task, kind)) {
        if (skip-- > 0) continue
        if (!remaining--) { more = true; break }
        items.push({ id: entry.id, title: entry.title, revision: entry.revision, document: entry.document, token: null, choices: 'choices' in entry ? entry.choices : undefined })
      }
    }
    return { items, next_cursor: more ? cursor + 10 : null }
  }

  decide(input: Extract<BankRequest, { action: 'decide' }>) {
    const { task_id: task, kind, id, revision, token, confirm } = input
    this.current(task, kind, { id, revision })
    const pending = this.db.prepare('SELECT token FROM practice_deletions WHERE task_id=? AND kind=? AND id=? AND revision=?').pluck().get(task, kind, id, revision)
    if ((pending ?? null) !== token || !confirm && !pending) return conflict()
    if (confirm) this.db.prepare('UPDATE practice_versions SET removed=1 WHERE task_id=? AND kind=? AND id=?').run(task, kind, id)
    this.db.prepare('DELETE FROM practice_deletions WHERE task_id=? AND token=?').run(task, token)
    return { deleted: confirm, id, revision }
  }

  tools(task: string, writable: boolean, effect: Effect, reconcile: NonNullable<HarnessTool['reconcile']>, authorize: () => void,
    publish: (scope: ToolScope, title: string, bodies: MaterialExercise[], basedOn: string[]) => Publication,
    validate: NonNullable<HarnessTool['validateReplay']>, quizMode = false): HarnessTool[] {
    const tools: HarnessTool[] = []
    const define = (name: string, description: string, parameters: object): HarnessTool['definition'] => ({ type: 'function', function: { name, description, parameters } })
    const write = (name: string, description: string, parameters: object, apply: (input: ToolInput, scope: ToolScope) => object, delivery = false) => {
      tools.push({ definition: define(name, description, parameters), reconcile, refreshResult: true,
        ...(quizMode && name === 'create_quiz' ? { offerParameters: quizParameters({}, inlineQuestion), enforceOfferParameters: true,
          modelDescription: () => 'Publish ordered question revisions or inline questions. Match the requested topic and question/option counts. correct_choice is zero-based. Omit label for automatic numbering. For based_on sections read the records first.' } : {}),
        contract: { version: 1, effect: 'content-write', authorize, ...(delivery ? { delivery: { location: 'Practice quizzes', receiptOnly: true as const } } : {}),
          evidence(value) {
            const result = value as Ref & Partial<Publication>
            return { state: 'confirmed', results: [result.document ? { kind: 'learning-material', id: result.document, version: result.version, locator: result.receipt }
              : { kind: name.startsWith('delete') ? 'deletion-request' : 'question', id: result.id, version: result.revision }] }
          } }, validateReplay: delivery ? validate : undefined,
        run: (input, _signal, scope) => effect(scope, () => { authorize(); return apply(input, scope) }) })
    }
    for (const kind of ['question', 'quiz'] as const) {
      const list = (input: ToolInput) => {
        const page = this.directory(task, kind, Number(input.cursor ?? 0))
        return { ...page, items: page.items.map(({ token: _token, choices: _choices, ...entry }) => entry) }
      }
      const read = (input: ToolInput) => {
        if (String(input.id).startsWith('legacy:')) {
          for (const entry of this.legacy(task, kind, String(input.id).split(':')[1])) {
            if (entry.id === input.id && (!input.revision || input.revision === entry.revision)) return entry
          }
          return unavailable()
        }
        const row = this.get(task, kind, String(input.id), input.revision as number | undefined)
        const identity = { id: row.id, revision: row.revision }
        if (kind === 'question') return { ...identity, ...publicExercise(this.resolve(task, row)) }
        const quiz = JSON.parse(row.body) as Quiz
        return { ...identity, title: quiz.title, document: row.document, questions: quiz.questions.map((question, index) => {
          const source = { document_id: row.document!, block_id: question.block_id ?? `block-${index + 1}`, question_revision: 1 }
          return { ...question, source, ...publicExercise(this.readSource(task, source)) }
        }) }
      }
      const access = (item: Ref) => {
        if (item.id.startsWith('legacy:')) { read({id:item.id,revision:item.revision}); return }
        const row = this.get(task,kind,item.id,item.revision)
        if (kind === 'question') this.resolve(task,row)
      }
      tools.push({ definition: define(kind === 'quiz' ? 'list_quizzes' : 'list_questions', `List current ${kind}s.`, object({ cursor: { type: 'integer', minimum: 0 } }, [])),
        run: list, interruptibleRead: true, refreshResult: true, validateReplay(_input, previous) {
          for (const item of (previous as ReturnType<typeof list> | undefined)?.items ?? []) access(item)
        } },
      { definition: define(`read_${kind}`, `Read a ${kind} without answers.`, object(ref, ['id'])), run: read,
        interruptibleRead: true, refreshResult: true, validateReplay: (_input,previous) => {
          if (!previous) return
          access(previous as Ref)
          for (const question of (previous as {questions?: {source:MaterialQuestion}[]}).questions ?? []) this.readSource(task,question.source)
        } })
      if (!writable) continue
      write(`delete_${kind}`, 'Request user confirmation in Practice. Does not delete immediately.', object(ref), input => {
        const target = this.current(task, kind, input)
        this.db.prepare('INSERT OR IGNORE INTO practice_deletions VALUES (?,?,?,?,?)').run(task, kind, target.id, target.revision, randomUUID())
        return { id: target.id, revision: target.revision, state: 'awaiting_user_confirmation' }
      })
      for (const update of [false, true]) {
        const name = `${update ? 'update' : 'create'}_${kind}`, target = update ? ref : {}
        if (kind === 'question') {
          write(name, 'Save a bank question. correct_choice is zero-based.', object({ ...target, item }), input => {
            const body: MaterialExercise = { ...input.item as MaterialExercise, kind: 'exercise', reveal: 'after_submit' }
            validateQuizQuestion(body)
            return this.save(task, kind, body, update ? this.current(task, kind, input) : undefined)
          })
        } else {
          write(name, 'Publish ordered question revisions or inline questions. correct_choice is zero-based. based_on lists required history sections.', quizParameters(target, item), (input, scope) => {
            const previous = update ? this.current(task, kind, input) : undefined
            const title = String(input.title).trim()
            const requested = input.questions as (Ref | MaterialExercise)[]
            if (quizMode && previous) {
              const prior = JSON.parse(previous.body) as Quiz
              if (prior.title === title && prior.questions.length === requested.length && requested.every((value, index) => {
                const pinned = prior.questions[index]!
                if ('id' in value) return pinned.id === value.id && pinned.revision === value.revision
                const body = this.resolve(task, this.get(task, 'question', pinned.id, pinned.revision))
                return isDeepStrictEqual(body, { ...value, kind: 'exercise', reveal: 'after_submit' })
              })) throw new ContractError('PRACTICE_DUPLICATE', 'The quiz is already published unchanged. Continue other requested work or finish.')
            }
            const questions = requested.map((value, index) => this.question(task,
              quizMode && !update && !('id' in value) && value.label === undefined ? { ...value, label: String(index + 1) } : value))
            if (new Set(questions.map(question => question.ref.id)).size !== questions.length) throw new ContractError('PRACTICE_DUPLICATE', 'Use each question once.')
            const result = publish(scope, title, questions.map(question => question.body), (input.based_on ?? []) as string[])
            return { ...result, ...this.save(task, kind, { title, questions: questions.map(question => question.ref) }, previous, result.document),
              ...(quizMode ? { published: true, question_count: questions.length, next: 'No confirmation write needed. Complete remaining requests or finish.' } : {}) }
          }, true)
        }
      }
    }
    return tools
  }
}
