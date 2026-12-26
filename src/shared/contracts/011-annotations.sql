CREATE TABLE IF NOT EXISTS study_annotations (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 document_id TEXT NOT NULL, version TEXT NOT NULL, anchor TEXT NOT NULL,
 color TEXT NOT NULL, note TEXT NOT NULL, revision INTEGER NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, undo_until INTEGER
);
CREATE INDEX IF NOT EXISTS annotation_document ON study_annotations(task_id,document_id,undo_until);
