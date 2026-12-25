CREATE TABLE IF NOT EXISTS task_order_state (
 id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
);
INSERT OR IGNORE INTO task_order_state VALUES (1,1);
CREATE TABLE IF NOT EXISTS task_positions (
 task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 position INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS task_order_created AFTER INSERT ON tasks BEGIN
 UPDATE task_order_state SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS task_order_deleted AFTER DELETE ON tasks BEGIN
 UPDATE task_order_state SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS task_order_deleting AFTER UPDATE OF state ON tasks WHEN NEW.state='deleting' AND OLD.state!='deleting' BEGIN
 UPDATE task_order_state SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS task_order_organized AFTER INSERT ON task_organization BEGIN
 DELETE FROM task_positions WHERE task_id=NEW.task_id;
 UPDATE task_order_state SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS task_order_reorganized AFTER UPDATE ON task_organization BEGIN
 DELETE FROM task_positions WHERE task_id=NEW.task_id;
 UPDATE task_order_state SET revision=revision+1;
END;
CREATE TABLE IF NOT EXISTS study_documents (
 task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 document_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, last_read_at INTEGER,
 PRIMARY KEY(task_id,document_id)
);
CREATE TABLE IF NOT EXISTS study_section_events (
 task_id TEXT NOT NULL, document_id TEXT NOT NULL, version TEXT NOT NULL,
 revision INTEGER NOT NULL, section_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
 completed INTEGER NOT NULL CHECK(completed IN (0,1)), occurred_at INTEGER NOT NULL,
 PRIMARY KEY(task_id,document_id,revision),
 FOREIGN KEY(task_id,document_id) REFERENCES study_documents(task_id,document_id) ON DELETE CASCADE
);
