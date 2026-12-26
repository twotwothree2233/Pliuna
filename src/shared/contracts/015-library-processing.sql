CREATE TABLE IF NOT EXISTS library_roots (
 resource_id TEXT PRIMARY KEY REFERENCES resources(id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS library_jobs (
 resource_id TEXT PRIMARY KEY REFERENCES library_items(resource_id) ON DELETE CASCADE,
 job_id TEXT NOT NULL UNIQUE, version TEXT NOT NULL, processor TEXT NOT NULL,
 state TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0, error TEXT, ocr INTEGER NOT NULL DEFAULT 0,
 extracted TEXT, pages INTEGER NOT NULL DEFAULT 0, summary TEXT
);
CREATE INDEX IF NOT EXISTS library_queue ON library_jobs(state);
CREATE TABLE IF NOT EXISTS library_segments (
 segment_id INTEGER PRIMARY KEY,
 resource_id TEXT NOT NULL REFERENCES library_jobs(resource_id) ON DELETE CASCADE,
 ordinal INTEGER NOT NULL, page INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL,
 body TEXT NOT NULL, indexed TEXT, UNIQUE(resource_id,ordinal)
);
CREATE VIRTUAL TABLE IF NOT EXISTS library_fts USING fts5(indexed, content=library_segments, content_rowid=segment_id, tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS library_unindex AFTER DELETE ON library_segments WHEN OLD.indexed IS NOT NULL BEGIN
 INSERT INTO library_fts(library_fts,rowid,indexed) VALUES('delete',OLD.segment_id,OLD.indexed);
END;
CREATE TRIGGER IF NOT EXISTS library_enqueue AFTER INSERT ON library_items BEGIN
 INSERT INTO library_jobs(resource_id,job_id,version,processor,state)
 SELECT id,lower(hex(randomblob(16))),sha256,'local-1','queued' FROM resources WHERE id=NEW.resource_id;
END;
INSERT INTO library_jobs(resource_id,job_id,version,processor,state)
 SELECT item.resource_id,lower(hex(randomblob(16))),asset.sha256,'local-1','queued'
 FROM library_items item JOIN resources asset ON asset.id=item.resource_id
 WHERE item.removed=0 AND NOT EXISTS (SELECT 1 FROM library_jobs job WHERE job.resource_id=item.resource_id);
CREATE TRIGGER IF NOT EXISTS library_stop AFTER UPDATE OF removed ON library_items WHEN NEW.removed=1 BEGIN
 UPDATE library_jobs SET state='cancelled' WHERE resource_id=NEW.resource_id AND state IN ('queued','running');
END;
