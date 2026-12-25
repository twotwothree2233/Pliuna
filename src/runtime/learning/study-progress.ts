import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { parseContentMarkup, structuredTitleKey, studySectionKey } from '../../shared/formatted-content'
import type { ReadingProgress, SectionChange } from '../../shared/learning-practice'
import type { TaskListItem } from '../../shared/types'
import { ContractError } from '../../shared/validation'
import type { LearningHarnessRuntime } from './harness-runtime'
import type { StudyTarget } from '../../shared/study-home'
import type { MaterialQuestion } from '../../shared/learning-presentation'

type Summary = Pick<TaskListItem, 'progress' | 'last_read_at'>
const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex')

export class StudyProgress {
  private summaries = new Map<string, Summary>()
  private changes = -1
  constructor(private db: Database.Database, private harness: LearningHarnessRuntime) {}

  private sections(task: string, document: string, version?: string, labels?: Map<string, string>) {
    const fragment = this.harness.present({ type: 'host.learning.fragment', task_id: task, material_id: document })
    if (!('blocks' in fragment) || (version !== undefined && fragment.version !== version))
      throw new ContractError('SOURCE_STALE', '讲义版本已改变，请重新打开当前讲义')
    const sections = new Map<string, string>()
    for (const block of fragment.blocks) {
      if (block.title) sections.set(studySectionKey(block.id, structuredTitleKey), fingerprint(JSON.stringify([block.title, block.revision])))
      if (block.title) labels?.set(studySectionKey(block.id, structuredTitleKey), block.title)
      if (block.kind !== 'markdown') continue
      for (const heading of parseContentMarkup(block.fallback).headings) {
        const body = heading.before === undefined ? block.fallback : block.fallback.slice(heading.before, heading.end)
        sections.set(studySectionKey(block.id, heading.key), fingerprint(body.trimEnd()))
        labels?.set(studySectionKey(block.id, heading.key), heading.title)
      }
    }
    return sections
  }

  authorizeLesson(task: string, document: string) {
    if (!this.harness.canReadMaterial(task,document)) throw new ContractError('CONTENT_ACCESS_DENIED','The lesson is unavailable.')
  }

  targets(task: string, document_id: string, version: string, cursor: number) {
    const labels = new Map<string, string>()
    const state = this.read(task, document_id, version, undefined, labels)
    const completed = new Set(state.completed_keys)
    const items = [...labels].slice(cursor, cursor + 20).map(([key, title]) => {
      const [block_id, section_key] = JSON.parse(key) as [string, string]
      return { title, completed: completed.has(key), ref: { document_id, version, block_id, section_key } }
    })
    return { items, total: state.total, next_cursor: cursor + items.length < state.total ? cursor + items.length : null }
  }

  hasSection(task: string, ref: StudyTarget) {
    return this.sections(task, ref.document_id, ref.version).has(studySectionKey(ref.block_id, ref.section_key))
  }

  canReadQuestion(task: string, question: MaterialQuestion) {
    return this.harness.practice.canRead(task, question)
  }

  read(task: string, document: string, version?: string, change?: SectionChange, labels?: Map<string, string>): ReadingProgress {
    const sections = this.sections(task, document, version, labels)
    const state = this.db.prepare('SELECT revision,last_read_at FROM study_documents WHERE task_id=? AND document_id=?')
      .get(task, document) as { revision: number; last_read_at: number | null } | undefined
    const events = this.db.prepare(`SELECT section_key,fingerprint,completed FROM study_section_events
      WHERE task_id=? AND document_id=? ORDER BY revision DESC`).iterate(task, document) as IterableIterator<{ section_key: string; fingerprint: string; completed: number }>
    const seen = new Set<string>(), completed = new Set<string>()
    for (const event of events) {
      if (seen.has(event.section_key)) continue
      seen.add(event.section_key)
      if (event.completed && sections.get(event.section_key) === event.fingerprint) completed.add(event.section_key)
    }
    let revision = state?.revision ?? 0
    if (change) {
      const key = change.section_key, hash = sections.get(key), done = change.action === 'complete'
      if (!hash) throw new ContractError('SOURCE_STALE', '小节已改变或不可访问，请重新定位')
      if (revision !== change.expected_revision) throw new ContractError('REVISION_CONFLICT', '另一窗口已更新进度，请核对后重试')
      if (done !== completed.has(key)) {
        revision++
        this.db.prepare(`INSERT INTO study_documents(task_id,document_id,revision) VALUES (?,?,?)
          ON CONFLICT(task_id,document_id) DO UPDATE SET revision=excluded.revision`).run(task, document, revision)
        this.db.prepare(`INSERT INTO study_section_events(task_id,document_id,version,revision,section_key,fingerprint,completed,occurred_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(task, document, version, revision, key, hash, Number(done), Date.now())
        if (done) completed.add(key); else completed.delete(key)
      }
    }
    return { revision, completed_keys: [...sections.keys()].filter(key => completed.has(key)), total: sections.size, last_read_at: state?.last_read_at ?? null }
  }

  summary(task: string): Summary {
    const changes = this.db.prepare('SELECT total_changes()').pluck().get() as number
    if (changes !== this.changes) { this.summaries.clear(); this.changes = changes }
    const cached = this.summaries.get(task)
    if (cached) return cached
    let total = 0, completed = 0, lastRead = 0
    for (const document of this.harness.presentation.documentIds(task)) {
      try {
        const progress = this.read(task, document)
        total += progress.total; completed += progress.completed_keys.length
        lastRead = Math.max(lastRead, progress.last_read_at ?? 0)
      } catch (error) {
        if (!(error instanceof ContractError)) throw error
      }
    }
    const result = { ...(total ? { progress: { completed, total } } : {}), ...(lastRead ? { last_read_at: lastRead } : {}) }
    this.summaries.set(task, result)
    return result
  }
}
