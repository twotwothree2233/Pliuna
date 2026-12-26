import Database from 'better-sqlite3'
import { writeFileSync } from 'node:fs'
import { managedRegularFile, entryExistsSync, flushDirectorySync, flushFileSync } from '../../platform/files'
import { protectPrivatePath } from '../../platform/permissions'
import { ContractError } from '../../shared/validation'
import coreSql from '../../shared/contracts/001-core.sql?raw'
import runnerSql from '../../shared/contracts/002-runner.sql?raw'
import organizationSql from '../../shared/contracts/006-task-organization.sql?raw'
import workspaceQuerySql from '../../shared/contracts/007-workspace-query-indexes.sql?raw'
import receiptSql from '../../shared/contracts/008-operation-receipts.sql?raw'
import studySql from '../../shared/contracts/009-study-progress.sql?raw'
import homeSql from '../../shared/contracts/010-study-home.sql?raw'
import annotationSql from '../../shared/contracts/011-annotations.sql?raw'
import notesSql from '../../shared/contracts/016-notes.sql?raw'
import cardFlowSql from '../../shared/contracts/017-card-flow.sql?raw'
import cardSql from '../../shared/contracts/012-cards.sql?raw'
import reviewSql from '../../shared/contracts/013-learning-review.sql?raw'
import librarySql from '../../shared/contracts/014-library.sql?raw'
import processingSql from '../../shared/contracts/015-library-processing.sql?raw'
import type { PluginCopy } from '../plugins/package'
import type { RestoreJournal } from './restore-journal'
import { installChapterSchema } from '../runner/chapter-state'
import { installContentTreeSchema } from '../runner/content-tree-state'
import { installProductionIdentitySchema } from '../runner/production-schema'
import { installHarnessSchema } from '../harness/schema'
import { installAnswerIntents } from '../learning/answer-intents'

export type BusinessSchema = 1 | 2
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }

// Business versions do not describe file identities or independent control files.
export function readBusinessSchema(db: Database.Database): BusinessSchema {
  const rows = db.prepare('SELECT version FROM schema_version ORDER BY version').all() as { version: number }[]
  if (rows.length !== 1 || (rows[0]?.version !== 1 && rows[0]?.version !== 2)) fail('SCHEMA_VERSION', 'Unsupported business database version')
  return rows[0]!.version as BusinessSchema
}

export function hasV2Writes(db: Database.Database): boolean {
  if (readBusinessSchema(db) !== 2) return false
  const row = db.prepare('SELECT v2_writes FROM business_upgrade_state WHERE id=1').get() as { v2_writes: number } | undefined
  if (!row || ![0, 1].includes(row.v2_writes)) fail('SCHEMA_UPGRADE_STATE', 'Business upgrade evidence is unavailable; downgrade is closed')
  return row!.v2_writes === 1
}

export function purgeRunnerTask(db: Database.Database, task: string): void {
  if (!db.inTransaction) fail('TASK_DELETE_TRANSACTION', 'Runner history must be removed in the controlled Task deletion transaction')
  if (readBusinessSchema(db) === 1) return
  db.prepare('DELETE FROM harness_runs WHERE task_id=?').run(task)
  for (const table of ['runner_production_submissions', 'runner_artifact_slots', 'runner_content_intent_relations', 'runner_content_tree_cursors', 'runner_content_tree_heads', 'runner_content_trees', 'runner_chapter_assemblies', 'runner_chapter_publication_evidence', 'runner_chapter_publications', 'runner_chapter_inheritance', 'runner_chapter_proposals', 'runner_chapter_intents', 'runner_content_scope_revisions', 'runner_chapter_updates', 'runner_chapter_heads', 'runner_chapter_manifests', 'runner_chapter_resources', 'runner_deliveries', 'runner_view_mappings', 'runner_manifests', 'runner_surface_history', 'runner_publications', 'runner_batches', 'runner_scopes', 'runner_index_cursors', 'runner_index_reads', 'runner_contribution_inventories', 'runner_work_outputs', 'runner_inventory_sources', 'runner_artifacts', 'runner_candidates', 'runner_artifact_owners', 'runner_outlines', 'runner_attempts', 'runner_work', 'runner_runs', 'runner_budget_reservations', 'runner_budgets', 'runner_content_removals', 'runner_content_plans', 'runner_consumptions', 'runner_inputs']) db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(task)
}

function installWriteEvidence(db: Database.Database, previous: BusinessSchema | null): void {
  db.exec('CREATE TABLE business_upgrade_state (id INTEGER PRIMARY KEY CHECK(id=1), previous_schema INTEGER CHECK(previous_schema=1 OR previous_schema IS NULL), v2_writes INTEGER NOT NULL DEFAULT 0 CHECK(v2_writes IN (0,1)))')
  db.prepare('INSERT INTO business_upgrade_state(id,previous_schema,v2_writes) VALUES (1,?,0)').run(previous)
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schema_version','business_upgrade_state')").all() as { name: string }[]
  const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"'
  for (const { name } of tables) for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER ${quote(`business_v2_${name}_${event.toLowerCase()}`)} AFTER ${event} ON ${quote(name)} BEGIN UPDATE business_upgrade_state SET v2_writes=1 WHERE id=1 AND v2_writes=0; END`)
  }
}

function installTaskOrganization(db: Database.Database, fresh = false): void {
  db.transaction(() => {
    db.exec(organizationSql)
    db.exec(receiptSql)
    db.exec(studySql)
    db.exec(homeSql)
    db.exec(annotationSql)
    db.exec(notesSql)
    db.exec(cardSql)
    db.exec(reviewSql)
    db.exec(cardFlowSql)
    db.prepare('INSERT OR IGNORE INTO study_card_flow(id,default_policy) VALUES(1,?)').run(fresh ? 'unlimited' : 'limit')
    db.exec(librarySql)
    db.exec(processingSql)
    for (const table of ['skill_files', 'skill_catalog', 'skill_revisions', 'skill_revision_details', 'skill_operations', 'study_card_flow', 'study_card_flow_events', 'study_card_reinforcement', 'study_card_flow_undo', 'study_card_extra_seen']) for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS business_v2_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN UPDATE business_upgrade_state SET v2_writes=1 WHERE id=1 AND v2_writes=0; END`)
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('library_jobs') WHERE name='summary_model'").get()) {
      db.exec(`ALTER TABLE library_jobs ADD COLUMN summary_model TEXT;
        ALTER TABLE library_jobs ADD COLUMN summary_revision INTEGER;
        UPDATE library_jobs SET summary=NULL,completed=min(completed,4) WHERE summary IS NOT NULL OR completed=5`)
    }
    for (const table of ['library_items', 'library_bindings', 'library_roots', 'library_jobs', 'library_segments', 'task_positions', 'study_documents', 'study_section_events', 'study_settings', 'study_plans', 'study_sessions', 'study_intervals', 'study_annotations', 'study_notes', 'study_note_images', 'study_cards', 'study_rounds', 'study_ratings', 'study_card_mistakes', 'study_mistakes', 'study_mistake_events', 'study_mistake_cards', 'study_card_drafts', 'study_card_origins']) for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS business_v2_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN UPDATE business_upgrade_state SET v2_writes=1 WHERE id=1 AND v2_writes=0; END`)
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('task_organization') WHERE name='archived_at'").get()) {
      db.exec('ALTER TABLE task_organization ADD COLUMN archived_at INTEGER CHECK(archived_at IS NULL OR archived_at > 0)')
    }
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS business_v2_task_organization_${event.toLowerCase()} AFTER ${event} ON task_organization BEGIN UPDATE business_upgrade_state SET v2_writes=1 WHERE id=1 AND v2_writes=0; END`)
    }
  })()
}

function installWorkspaceQueries(db: Database.Database): void {
  const indexed = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_page_publications'").get()
  db.exec(workspaceQuerySql)
  if (!indexed) db.exec('INSERT OR IGNORE INTO workspace_page_publications SELECT * FROM workspace_page_publication_items')
}

function assertBusinessV2(db: Database.Database): void {
  if (readBusinessSchema(db) !== 2 || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='runner_content_removals'").get())
    fail('SCHEMA_VERSION', 'This workspace uses a pre-release format. Open a workspace created with the current format.')
}

export function assertCurrentBusinessFormat(db: Database.Database): void {
  assertBusinessV2(db)
  const tables = db.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('harness_runs','harness_delivery_receipts')").pluck().get()
  if (tables !== 2) fail('SCHEMA_VERSION', 'This workspace uses a pre-release format. Open a workspace created with the current format.')
}

function installBusinessExtensions(db: Database.Database): void {
  assertBusinessV2(db)
  db.transaction(() => {
    installChapterSchema(db)
    installContentTreeSchema(db)
    installProductionIdentitySchema(db)
    installHarnessSchema(db)
    installAnswerIntents(db)
    installTaskOrganization(db)
    installWorkspaceQueries(db)
  }).immediate()
}

export function assertLearningPreflight(db: Database.Database): void {
  assertCurrentBusinessFormat(db)
  for (const table of ['harness_runs', 'harness_work', 'harness_delivery_receipts', 'learning_answer_intents', 'learning_feedback_receipts', 'learning_form_practice_owners']) {
    if (db.prepare(`PRAGMA foreign_key_check(${table})`).get()) fail('LEARNING_DB_PREFLIGHT', 'Learning execution references require reconciliation before accepting new work')
  }
  const invalid = db.prepare(`SELECT 1 FROM harness_runs h JOIN requests q ON q.id=h.request_id JOIN records r ON r.id=h.input_record_id
    WHERE q.task_id<>h.task_id OR r.task_id<>h.task_id OR json_extract(r.payload_json,'$.request_id') IS NOT h.request_id
      OR r.kind<>CASE WHEN json_type(q.input_json,'$.learning_preparation') IS NOT NULL THEN 'learning.help.input'
        WHEN json_type(q.input_json,'$.learning_feedback.material_question') IS NOT NULL THEN 'learning.practice.input' ELSE 'message.user' END
      OR r.kind='learning.practice.input' AND json_extract(q.input_json,'$.learning_feedback') IS NOT json_extract(r.payload_json,'$.learning_feedback')
    UNION ALL SELECT 1 FROM learning_answer_intents i JOIN answers a ON a.id=i.answer_id JOIN view_history v ON v.id=a.view_history_id
    WHERE a.task_id<>i.task_id OR v.task_id<>i.task_id OR a.form_id<>i.form_id OR v.view_id<>i.view_id OR v.view_revision<>i.view_revision
    UNION ALL SELECT 1 FROM learning_feedback_receipts f JOIN answers a ON a.id=f.answer_id JOIN records m ON m.id=f.message_id JOIN requests q ON q.id=f.request_id
    WHERE a.task_id<>f.task_id OR m.task_id<>f.task_id OR q.task_id<>f.task_id OR m.kind<>'harness.answer'
    UNION ALL SELECT 1 FROM learning_form_practice_owners o JOIN requests q ON q.id=o.request_id JOIN harness_work w ON w.id=o.work_id
      JOIN harness_runs h ON h.id=w.run_id
    WHERE q.task_id<>o.task_id OR h.task_id<>o.task_id OR h.request_id<>o.request_id
      OR json_extract(q.input_json,'$.learning_feedback.intent_key') IS NOT o.intent_key
      OR json_extract(q.input_json,'$.learning_feedback.view_id') IS NOT o.view_id
      OR json_extract(q.input_json,'$.learning_feedback.view_revision') IS NOT o.view_revision
      OR json_extract(q.input_json,'$.learning_feedback.form_id') IS NOT o.form_id LIMIT 1`).get()
  if (invalid) fail('LEARNING_DB_PREFLIGHT', 'Learning records do not match their task and original version')
}

// Only a private candidate or a brand-new database may be passed here.
export function upgradeCandidate(db: Database.Database, previous: BusinessSchema | null = 1): void {
  const version = readBusinessSchema(db)
  if (version === 2) { hasV2Writes(db); installBusinessExtensions(db); return }
  if (db.pragma('quick_check', { simple: true }) !== 'ok' || (db.pragma('foreign_key_check') as unknown[]).length) fail('SCHEMA_UPGRADE_INVALID', 'Legacy business database requires inspection before upgrade')
  db.transaction(() => {
    db.exec(runnerSql)
    installChapterSchema(db)
    installContentTreeSchema(db)
    installProductionIdentitySchema(db)
    installHarnessSchema(db)
    installAnswerIntents(db)
    db.prepare('UPDATE schema_version SET version=2,applied_at=? WHERE version=1').run(new Date().toISOString())
    installWriteEvidence(db, previous)
    installTaskOrganization(db, previous === null)
    installWorkspaceQueries(db)
  })()
  if (readBusinessSchema(db) !== 2 || (db.pragma('foreign_key_check') as unknown[]).length) fail('SCHEMA_UPGRADE_INVALID', 'Upgraded business database is inconsistent')
}

function configure(db: Database.Database): void {
  db.pragma('foreign_keys=ON'); db.pragma('journal_mode=WAL'); db.pragma('synchronous=FULL')
}

export function openBusinessDatabase(root: string, file: string): Database.Database {
  const path = managedRegularFile(root, file)
  const probe = new Database(path, { fileMustExist: true, readonly: true })
  try { assertCurrentBusinessFormat(probe) } finally { probe.close() }
  // Closing the raw permission-check descriptor can release SQLite's process locks.
  protectPrivatePath(path, 'file')
  const db = new Database(path, { fileMustExist: true })
  try {
    hasV2Writes(db)
    configure(db)
    installBusinessExtensions(db)
    return db
  } catch (error) { db.close(); throw error }
}

// The caller holds ownDirectory for this entire operation and runtime lifetime.
export function prepareBusinessDatabase(root: string, journal: RestoreJournal, plugins: () => PluginCopy[] = () => [], currentFormatOnly = false): Database.Database {
  const path = managedRegularFile(root, journal.selected()), present = entryExistsSync(path)
  let db = new Database(path, { fileMustExist: present, readonly: present })
  let switched = false, prepared = false
  try {
    const schema = present && db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").get()
    if (present) {
      if (!schema && (db.prepare('SELECT count(*) AS n FROM sqlite_master').get() as { n: number }).n) fail('SCHEMA_VERSION', 'Existing database has no supported business schema')
      if (schema && currentFormatOnly) assertCurrentBusinessFormat(db)
      db.close()
    }
    protectPrivatePath(path, 'file')
    if (present) db = new Database(path, { fileMustExist: true })
    if (!schema) {
      configure(db)
      db.transaction(() => { db.exec(coreSql); upgradeCandidate(db, null) })()
      return db
    }
    if (readBusinessSchema(db) === 2) { hasV2Writes(db); configure(db); installBusinessExtensions(db); return db }

    db.exec('BEGIN EXCLUSIVE')
    const operation = journal.prepareUpgrade(db, plugins()); prepared = true
    const body = db.serialize()
    for (const image of [operation.target, operation.rollback]) {
      const destination = managedRegularFile(root, image.file)
      writeFileSync(destination, body, { flag: 'wx', mode: 0o600 })
      protectPrivatePath(destination, 'file'); flushFileSync(destination)
    }
    flushDirectorySync(root)
    const candidate = new Database(managedRegularFile(root, operation.target.file), { fileMustExist: true })
    try { configure(candidate); upgradeCandidate(candidate); candidate.pragma('wal_checkpoint(TRUNCATE)') }
    finally { candidate.close() }
    journal.seal()
    db.exec('ROLLBACK'); db.close()
    journal.switch(); switched = true
    db = openBusinessDatabase(root, journal.selected())
    journal.finish('completed')
    return db
  } catch (error) {
    if (db.open) { if (db.inTransaction) db.exec('ROLLBACK'); db.close() }
    if (prepared) {
      if (switched || journal.phase() === 'switched') journal.rollback()
      else if (journal.phase() === 'preparing') journal.finish('rolled_back')
    }
    if (error instanceof ContractError) throw error
    return fail('SCHEMA_UPGRADE_FAILED', 'Business upgrade failed; original and registered copies remain retained')
  }
}
