CREATE INDEX IF NOT EXISTS runner_work_by_run ON runner_work(task_id,run_id);
CREATE INDEX IF NOT EXISTS runner_runs_by_goal ON runner_runs(task_id,request_id,intent_revision,purpose);
CREATE INDEX IF NOT EXISTS runner_batches_by_task ON runner_batches(task_id);
CREATE INDEX IF NOT EXISTS records_run_accounting ON records(task_id,json_extract(payload_json,'$.run_id'),sequence)
 WHERE kind='model.request.accounting' AND json_valid(payload_json);
CREATE UNIQUE INDEX IF NOT EXISTS records_material_removal ON records(task_id,json_extract(payload_json,'$.resource_id'))
 WHERE kind='material.removed';
CREATE INDEX IF NOT EXISTS view_history_by_bundle ON view_history(task_id,bundle_resource_id);
CREATE INDEX IF NOT EXISTS runner_chapter_proposals_by_bundle ON runner_chapter_proposals(task_id,bundle_resource_id);
CREATE INDEX IF NOT EXISTS records_retired_candidate ON records(task_id,json_extract(payload_json,'$.bundle_resource_id'))
 WHERE kind='content.operations.submitted' AND json_valid(payload_json);
CREATE INDEX IF NOT EXISTS records_resource_creation ON records(task_id,json_extract(payload_json,'$.resource_id'))
 WHERE kind='resource.created' AND json_valid(payload_json);
CREATE INDEX IF NOT EXISTS records_derivation_output ON records(task_id,CAST(json_extract(payload_json,'$.output.id') AS TEXT))
 WHERE kind='material.derived' AND json_valid(payload_json);

-- An index over the exact page revisions recorded by successful publication actions.
-- The action's current ownership and result are still checked when reading.
CREATE TABLE IF NOT EXISTS workspace_page_publications (
 task_id TEXT NOT NULL, view_id TEXT NOT NULL, view_revision INTEGER NOT NULL,
 publication_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
 revision_explicit INTEGER NOT NULL,
 PRIMARY KEY(task_id,view_id,view_revision,publication_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS workspace_page_publications_by_record ON workspace_page_publications(publication_id);

CREATE VIEW IF NOT EXISTS workspace_page_publication_items AS
 SELECT task_id, json_extract(body,'$.view_id') AS view_id,
   COALESCE(json_extract(body,'$.revision'),1) AS view_revision, publication_id,
   json_type(body,'$.revision') IS NOT NULL AS revision_explicit
 FROM (
   SELECT publication.task_id, publication.id AS publication_id, CASE WHEN item.type='object' THEN item.value END AS body
   FROM records publication, json_each(CASE WHEN json_valid(publication.payload_json) THEN publication.payload_json END,'$.views') item
   WHERE publication.kind='surface.published'
 )
 WHERE json_type(body,'$.view_id')='text' AND json_extract(body,'$.removed') IS NOT 1
   AND (json_type(body,'$.revision') IS NULL OR (json_type(body,'$.revision')='integer' AND json_extract(body,'$.revision')>0));

CREATE TRIGGER IF NOT EXISTS workspace_page_publication_insert AFTER INSERT ON records
 WHEN NEW.kind='surface.published' BEGIN
  INSERT OR IGNORE INTO workspace_page_publications SELECT * FROM workspace_page_publication_items WHERE publication_id=NEW.id;
 END;
CREATE TRIGGER IF NOT EXISTS workspace_page_publication_update AFTER UPDATE OF kind,payload_json,task_id ON records
 WHEN OLD.kind='surface.published' OR NEW.kind='surface.published' BEGIN
  DELETE FROM workspace_page_publications WHERE publication_id=OLD.id;
  INSERT OR IGNORE INTO workspace_page_publications SELECT * FROM workspace_page_publication_items WHERE publication_id=NEW.id;
 END;
