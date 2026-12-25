CREATE TABLE IF NOT EXISTS workspace_operation_receipts (
 workspace_generation TEXT NOT NULL,
 operation_key TEXT NOT NULL,
 digest TEXT NOT NULL,
 task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
 receipt_json TEXT,
 PRIMARY KEY(workspace_generation,operation_key)
);
CREATE INDEX IF NOT EXISTS workspace_operation_tasks ON workspace_operation_receipts(task_id);
CREATE TRIGGER IF NOT EXISTS clear_deleted_task_receipt AFTER UPDATE OF task_id ON workspace_operation_receipts
WHEN NEW.task_id IS NULL BEGIN
 UPDATE workspace_operation_receipts SET receipt_json=NULL WHERE rowid=NEW.rowid;
END;
