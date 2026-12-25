CREATE TABLE IF NOT EXISTS library_items (
 resource_id TEXT PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL DEFAULT 1, removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1))
);
CREATE TABLE IF NOT EXISTS library_bindings (
 task_id TEXT NOT NULL, resource_id TEXT NOT NULL REFERENCES library_items(resource_id) ON DELETE CASCADE,
 active INTEGER NOT NULL CHECK(active IN (0,1)), PRIMARY KEY(task_id,resource_id),
 FOREIGN KEY(task_id,resource_id) REFERENCES task_resources(task_id,resource_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS library_by_resource ON library_bindings(resource_id,active);
INSERT OR IGNORE INTO library_items(resource_id)
 SELECT link.resource_id FROM task_resources link JOIN records event ON event.task_id=link.task_id
 WHERE event.kind='material.imported' AND json_extract(event.payload_json,'$.resource_id')=link.resource_id
 AND NOT EXISTS (SELECT 1 FROM records deletion WHERE deletion.task_id=link.task_id AND deletion.kind='material.removed'
   AND json_extract(deletion.payload_json,'$.resource_id')=link.resource_id);
INSERT OR IGNORE INTO library_bindings
 SELECT link.task_id,link.resource_id,1 FROM task_resources link JOIN library_items item USING(resource_id)
 WHERE item.removed=0 AND NOT EXISTS (SELECT 1 FROM records deletion WHERE deletion.task_id=link.task_id AND deletion.kind='material.removed'
   AND json_extract(deletion.payload_json,'$.resource_id')=link.resource_id);
CREATE TRIGGER IF NOT EXISTS library_import AFTER INSERT ON records WHEN NEW.kind='material.imported'
 AND EXISTS (SELECT 1 FROM task_resources WHERE task_id=NEW.task_id AND resource_id=json_extract(NEW.payload_json,'$.resource_id')) BEGIN
 INSERT INTO library_items(resource_id) VALUES(json_extract(NEW.payload_json,'$.resource_id'));
 INSERT INTO library_bindings VALUES(NEW.task_id,json_extract(NEW.payload_json,'$.resource_id'),1);
END;
CREATE TRIGGER IF NOT EXISTS library_delete AFTER INSERT ON records WHEN NEW.kind='material.removed' BEGIN
 UPDATE library_bindings SET active=0 WHERE task_id=NEW.task_id AND resource_id=json_extract(NEW.payload_json,'$.resource_id');
 UPDATE library_items SET revision=revision+1 WHERE resource_id=json_extract(NEW.payload_json,'$.resource_id');
END;
