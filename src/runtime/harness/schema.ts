import type Database from 'better-sqlite3'

// Execution metadata is additive. The request and record tables retain the input.
export function installHarnessSchema(db: Database.Database): void {
  db.transaction(() => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS skill_files (
      package_id TEXT NOT NULL, path TEXT NOT NULL, body BLOB NOT NULL,
      PRIMARY KEY(package_id,path)
    );
    CREATE TABLE IF NOT EXISTS skill_catalog (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL, enabled INTEGER NOT NULL, deleted INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS skill_alias ON skill_catalog(name) WHERE deleted=0;
    CREATE TABLE IF NOT EXISTS skill_revisions (
      id TEXT NOT NULL REFERENCES skill_catalog(id), revision INTEGER NOT NULL, name TEXT NOT NULL,
      description TEXT NOT NULL, instructions TEXT NOT NULL, package_id TEXT, digest TEXT NOT NULL,
      PRIMARY KEY(id,revision)
    );
    CREATE TABLE IF NOT EXISTS skill_revision_details (
      id TEXT NOT NULL, revision INTEGER NOT NULL, display_name TEXT, manifest TEXT,
      PRIMARY KEY(id,revision), FOREIGN KEY(id,revision) REFERENCES skill_revisions(id,revision) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS skill_operations (
      operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS harness_runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      request_id TEXT NOT NULL UNIQUE REFERENCES requests(id),
      input_record_id TEXT NOT NULL UNIQUE REFERENCES records(id),
      request_key TEXT NOT NULL,
      engine TEXT NOT NULL CHECK(engine IN ('legacy','harness')),
      target_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK(generation >= 1),
      variant_id TEXT NOT NULL,
      variant_version INTEGER NOT NULL CHECK(variant_version >= 1),
      state TEXT NOT NULL CHECK(state IN ('queued','running','waiting','completed','partial','blocked','failed','cancelled')),
      reason TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(task_id, request_key),
      UNIQUE(task_id, target_id, generation)
    );
    CREATE INDEX IF NOT EXISTS harness_flow_owners ON harness_runs(task_id,created_at DESC,id DESC) WHERE engine='harness';
    DROP TABLE IF EXISTS harness_request_aliases;
    CREATE TABLE IF NOT EXISTS harness_abandoned_request_keys (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      request_key TEXT NOT NULL,
      PRIMARY KEY(task_id,request_key)
    );
    CREATE TABLE IF NOT EXISTS harness_independent_submissions (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      request_key TEXT NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload)),
      receipt TEXT NOT NULL CHECK(json_valid(receipt)),
      PRIMARY KEY(task_id,request_key)
    );
    CREATE TABLE IF NOT EXISTS harness_work (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES harness_runs(id) ON DELETE CASCADE,
      work_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      lane TEXT NOT NULL CHECK(lane IN ('foreground','background')),
      state TEXT NOT NULL CHECK(state IN ('ready','running','waiting','completed','blocked','failed','cancelled')),
      UNIQUE(run_id, work_key)
    );
    CREATE TABLE IF NOT EXISTS harness_work_inputs (
      work_id TEXT PRIMARY KEY REFERENCES harness_work(id) ON DELETE CASCADE,
      parent_id TEXT NOT NULL REFERENCES harness_work(id),
      instruction TEXT NOT NULL,
      grants_json TEXT NOT NULL CHECK(json_valid(grants_json))
    );
    CREATE TABLE IF NOT EXISTS harness_work_dependencies (
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      dependency_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      PRIMARY KEY(work_id,dependency_id)
    );
    CREATE TABLE IF NOT EXISTS harness_work_candidates (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      operation_key TEXT NOT NULL,
      body_json TEXT NOT NULL CHECK(json_valid(body_json)),
      grants_json TEXT NOT NULL CHECK(json_valid(grants_json)),
      UNIQUE(work_id,operation_key)
    );
    CREATE TABLE IF NOT EXISTS harness_work_questions (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES harness_runs(id) ON DELETE CASCADE,
      child_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      parent_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      ask_operation TEXT NOT NULL,
      question TEXT NOT NULL,
      grants_json TEXT NOT NULL CHECK(json_valid(grants_json)),
      notified INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','answered','closed')),
      answer TEXT,
      reason TEXT,
      reply_operation TEXT,
      UNIQUE(child_id,ask_operation),
      UNIQUE(parent_id,reply_operation)
    );
    CREATE INDEX IF NOT EXISTS harness_parent_questions ON harness_work_questions(parent_id,state,notified);
    CREATE TABLE IF NOT EXISTS harness_question_responses (
      id TEXT PRIMARY KEY,
      question_id TEXT NOT NULL REFERENCES harness_work_questions(id) ON DELETE CASCADE,
      parent_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      operation_key TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('progress','answer','close')),
      body TEXT,
      UNIQUE(parent_id,operation_key)
    );
    CREATE INDEX IF NOT EXISTS harness_question_response_lookup ON harness_question_responses(question_id,action);
    CREATE INDEX IF NOT EXISTS harness_work_dependants ON harness_work_dependencies(dependency_id);
    CREATE TABLE IF NOT EXISTS harness_work_awaits (
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      dependency_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      operation_key TEXT NOT NULL,
      PRIMARY KEY(work_id,operation_key)
    );
    CREATE TABLE IF NOT EXISTS harness_input_awaits (
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      operation_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      PRIMARY KEY(work_id,operation_key)
    );
    CREATE TABLE IF NOT EXISTS harness_events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES harness_runs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      ref_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS harness_events_by_run ON harness_events(run_id, cursor);
    CREATE INDEX IF NOT EXISTS harness_runs_by_engine ON harness_runs(engine, state, task_id);
    CREATE INDEX IF NOT EXISTS harness_work_by_lane ON harness_work(state, lane, run_id);
    CREATE TABLE IF NOT EXISTS harness_query_cursors (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      body TEXT NOT NULL CHECK(json_valid(body))
    );
    CREATE TABLE IF NOT EXISTS harness_call_receipts (
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      round INTEGER NOT NULL CHECK(round >= 1),
      ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
      call_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      status TEXT NOT NULL,
      code TEXT,
      PRIMARY KEY(work_id, round, ordinal),
      UNIQUE(work_id, round, call_id)
    );
    CREATE TABLE IF NOT EXISTS harness_budgets (
      run_id TEXT PRIMARY KEY REFERENCES harness_runs(id) ON DELETE CASCADE,
      token_limit INTEGER NOT NULL CHECK(token_limit > 0)
    );
    CREATE TABLE IF NOT EXISTS harness_attempts (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES harness_runs(id) ON DELETE CASCADE,
      resource TEXT NOT NULL CHECK(resource IN ('model','tool')),
      lane TEXT NOT NULL CHECK(lane IN ('foreground','background')),
      state TEXT NOT NULL CHECK(state IN ('active','expired','released','settled','unknown')),
      expires_at INTEGER NOT NULL,
      reserved_input INTEGER NOT NULL CHECK(reserved_input >= 0),
      reserved_output INTEGER NOT NULL CHECK(reserved_output >= 0),
      dispatched INTEGER NOT NULL DEFAULT 0 CHECK(dispatched IN (0,1)),
      input_tokens INTEGER CHECK(input_tokens >= 0),
      output_tokens INTEGER CHECK(output_tokens >= 0),
      settled_at INTEGER,
      CHECK((input_tokens IS NULL)=(output_tokens IS NULL))
    );
    DROP INDEX IF EXISTS harness_attempt_active_work;
    CREATE UNIQUE INDEX IF NOT EXISTS harness_attempt_active_model_work ON harness_attempts(work_id) WHERE state='active' AND resource='model';
    CREATE INDEX IF NOT EXISTS harness_attempt_active_resource ON harness_attempts(resource,lane,expires_at) WHERE state='active';
    CREATE INDEX IF NOT EXISTS harness_attempt_usage ON harness_attempts(run_id);
    CREATE TABLE IF NOT EXISTS harness_checkpoints (
      work_id TEXT PRIMARY KEY REFERENCES harness_work(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      body_json TEXT NOT NULL CHECK(json_valid(body_json))
    );
    CREATE TABLE IF NOT EXISTS harness_waits (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','resolved','closed')),
      operation_key TEXT,
      UNIQUE(work_id,kind,subject)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS harness_one_open_wait ON harness_waits(work_id) WHERE state='open';
    CREATE TABLE IF NOT EXISTS harness_input_handoffs (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      wait_id TEXT NOT NULL REFERENCES harness_waits(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      input_id TEXT NOT NULL,
      accepted_round INTEGER,
      UNIQUE(work_id,kind,subject)
    );
    CREATE TABLE IF NOT EXISTS harness_mailbox (
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      body_json TEXT NOT NULL CHECK(json_valid(body_json)),
      consumed_by TEXT UNIQUE REFERENCES harness_waits(id) ON DELETE SET NULL,
      PRIMARY KEY(work_id,kind,subject)
    );
    CREATE TABLE IF NOT EXISTS harness_bindings (
      run_id TEXT NOT NULL REFERENCES harness_runs(id) ON DELETE CASCADE,
      binding_key TEXT NOT NULL,
      body_json TEXT NOT NULL CHECK(json_valid(body_json)),
      PRIMARY KEY(run_id,binding_key)
    );
    CREATE TABLE IF NOT EXISTS harness_slots (
      run_id TEXT NOT NULL REFERENCES harness_runs(id) ON DELETE CASCADE,
      slot_key TEXT NOT NULL,
      required INTEGER NOT NULL CHECK(required IN (0,1)),
      prerequisites_json TEXT NOT NULL CHECK(json_valid(prerequisites_json)),
      PRIMARY KEY(run_id,slot_key)
    );
    CREATE TABLE IF NOT EXISTS harness_candidates (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      slot_key TEXT NOT NULL,
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      attempt_id TEXT NOT NULL REFERENCES harness_attempts(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      body_json TEXT CHECK(body_json IS NULL OR json_valid(body_json)),
      FOREIGN KEY(run_id,slot_key) REFERENCES harness_slots(run_id,slot_key) ON DELETE CASCADE,
      UNIQUE(run_id,slot_key,version)
    );
    CREATE TABLE IF NOT EXISTS harness_delivery_receipts (
      run_id TEXT NOT NULL,
      slot_key TEXT NOT NULL,
      candidate_id TEXT NOT NULL UNIQUE REFERENCES harness_candidates(id),
      business_ref TEXT NOT NULL,
      business_version INTEGER NOT NULL CHECK(business_version>=1),
      PRIMARY KEY(run_id,slot_key),
      FOREIGN KEY(run_id,slot_key) REFERENCES harness_slots(run_id,slot_key) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS harness_delivery_by_business_ref ON harness_delivery_receipts(business_ref);
    CREATE INDEX IF NOT EXISTS learning_material_publication_version ON records(task_id,
      json_extract(payload_json,'$.fragment_id'),json_extract(payload_json,'$.material_version'))
      WHERE kind='harness.answer' AND json_valid(payload_json) AND json_extract(payload_json,'$.delivery')='learning-material';
    CREATE TABLE IF NOT EXISTS harness_terminal_deliveries (
      work_id TEXT PRIMARY KEY REFERENCES harness_work(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES harness_runs(id) ON DELETE CASCADE,
      slot_key TEXT NOT NULL,
      pending_candidate_id TEXT REFERENCES harness_candidates(id) ON DELETE SET NULL,
      UNIQUE(run_id,slot_key)
    );
    CREATE TABLE IF NOT EXISTS harness_operations (
      work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
      operation_key TEXT NOT NULL,
      tool TEXT NOT NULL,
      PRIMARY KEY(work_id,operation_key)
    );
    CREATE TABLE IF NOT EXISTS harness_operation_state (
      work_id TEXT NOT NULL,
      operation_key TEXT NOT NULL,
      input TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('prepared','dispatched','confirmed','failed','unknown')),
      PRIMARY KEY(work_id,operation_key),
      FOREIGN KEY(work_id,operation_key) REFERENCES harness_operations(work_id,operation_key) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS harness_plugin_operation ON calls(
      task_id,json_extract(limits_json,'$.harness.run_id'),json_extract(limits_json,'$.harness.operation_key'))
      WHERE json_extract(limits_json,'$.harness.operation_key') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS harness_flow_actions ON actions(task_id,json_extract(source_json,'$.harness.run_id'),state,result)
      WHERE json_extract(source_json,'$.harness.operation_key') IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS harness_action_operation ON actions(
      task_id,json_extract(source_json,'$.harness.run_id'),json_extract(source_json,'$.harness.operation_key'))
      WHERE json_extract(source_json,'$.type')='learning.publication';
  `)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('skill_revision_details') WHERE name='trigger_mode'").get())
      db.exec("ALTER TABLE skill_revision_details ADD COLUMN trigger_mode TEXT NOT NULL DEFAULT 'manual' CHECK(trigger_mode IN ('manual','both','auto'))")
    const fields = new Set((db.pragma('table_info(harness_operation_state)') as { name: string }[]).map(column => column.name))
    for (const [name, type] of Object.entries({ contract_version: 'INTEGER', effect: 'TEXT', evidence_json: 'TEXT', result_json: 'TEXT', attempt_id: 'TEXT' }))
      if (!fields.has(name)) db.exec(`ALTER TABLE harness_operation_state ADD COLUMN ${name} ${type}`)
    if (!(db.pragma('table_info(harness_delivery_receipts)') as { name: string }[]).some(field => field.name === 'result_ref'))
      db.exec('ALTER TABLE harness_delivery_receipts ADD COLUMN result_ref TEXT CHECK(result_ref IS NULL OR json_valid(result_ref))')
    if (!(db.pragma('table_info(harness_waits)') as { name: string }[]).some(field => field.name === 'operation_key'))
      db.exec('ALTER TABLE harness_waits ADD COLUMN operation_key TEXT')
  }).immediate()
}
