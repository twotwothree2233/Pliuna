CREATE TABLE IF NOT EXISTS study_card_flow (
 id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL DEFAULT 0,
 policy_version INTEGER NOT NULL DEFAULT 1, default_policy TEXT NOT NULL CHECK(default_policy IN ('limit','unlimited')),
 step INTEGER NOT NULL DEFAULT 0, current TEXT, suspended TEXT, last_card_id TEXT, last_at INTEGER,
 waits TEXT NOT NULL DEFAULT '{"old":0,"reinforcement":0,"fresh":0}', extra_id TEXT, undo_event_id TEXT
);
CREATE TABLE IF NOT EXISTS study_card_flow_events (
 sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, item_id TEXT NOT NULL UNIQUE,
 card_id TEXT NOT NULL REFERENCES study_cards(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('formal','reinforcement','extra')), origin TEXT NOT NULL,
 at INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL CHECK(elapsed_ms BETWEEN 0 AND 120000), active_ranges TEXT NOT NULL,
 rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 4), first_seen INTEGER NOT NULL CHECK(first_seen IN (0,1)),
 algorithm TEXT, before TEXT, after TEXT, mastered INTEGER, weak INTEGER, due_at INTEGER, reverted_at INTEGER,
 CHECK((kind='formal' AND algorithm IS NOT NULL AND before IS NOT NULL AND after IS NOT NULL AND due_at IS NOT NULL)
    OR (kind<>'formal' AND first_seen=0 AND algorithm IS NULL AND before IS NULL AND after IS NULL AND due_at IS NULL AND mastered IS NULL AND weak IS NULL))
);
CREATE INDEX IF NOT EXISTS flow_event_card ON study_card_flow_events(card_id,at);
CREATE INDEX IF NOT EXISTS flow_event_at ON study_card_flow_events(at) WHERE reverted_at IS NULL;
CREATE INDEX IF NOT EXISTS flow_card_candidates ON study_cards(
 task_id, json_extract(schedule,'$.state'), json_extract(schedule,'$.due'), id, revision, rating
) WHERE removed=0;
CREATE TABLE IF NOT EXISTS study_card_reinforcement (
 card_id TEXT PRIMARY KEY REFERENCES study_cards(id) ON DELETE CASCADE,
 event_id TEXT NOT NULL REFERENCES study_card_flow_events(event_id) ON DELETE CASCADE,
 rating INTEGER NOT NULL CHECK(rating IN (1,2)), lapses INTEGER NOT NULL,
 base_step INTEGER NOT NULL, target_step INTEGER NOT NULL, fallback_at INTEGER NOT NULL, cooldown_until INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS flow_target ON study_card_reinforcement(target_step);
CREATE INDEX IF NOT EXISTS flow_fallback ON study_card_reinforcement(fallback_at);
CREATE TABLE IF NOT EXISTS study_card_flow_undo (
 id INTEGER PRIMARY KEY CHECK(id=1), event_id TEXT NOT NULL REFERENCES study_card_flow_events(event_id) ON DELETE CASCADE, delta TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS study_card_extra_seen (
 extra_id TEXT NOT NULL, card_id TEXT NOT NULL REFERENCES study_cards(id) ON DELETE CASCADE,
 seen INTEGER NOT NULL DEFAULT 0 CHECK(seen IN (0,1)), PRIMARY KEY(extra_id,card_id)
);
CREATE TRIGGER IF NOT EXISTS flow_remove_references AFTER DELETE ON study_cards BEGIN
 UPDATE study_card_flow SET
  revision=revision+1,
  current=CASE WHEN json_extract(current,'$.card_id')=OLD.id THEN NULL ELSE current END,
  suspended=CASE WHEN json_extract(suspended,'$.card_id')=OLD.id THEN NULL ELSE suspended END,
  last_card_id=CASE WHEN last_card_id=OLD.id THEN NULL ELSE last_card_id END,
  last_at=CASE WHEN last_card_id=OLD.id THEN NULL ELSE last_at END,
  undo_event_id=CASE WHEN last_card_id=OLD.id THEN NULL ELSE undo_event_id END
 WHERE id=1 AND (last_card_id=OLD.id OR json_extract(current,'$.card_id')=OLD.id OR json_extract(suspended,'$.card_id')=OLD.id);
END;
CREATE VIEW IF NOT EXISTS study_effective_ratings AS
 SELECT 'legacy' AS source, rated.rowid AS sequence, rated.item_id AS event_id, rated.item_id, rated.card_id, card.task_id,
 'formal' AS kind, rated.at, rated.elapsed_ms, rated.rating, rated.first_seen, rated.mastered, rated.weak, rated.due_at, rated.algorithm
 FROM study_ratings rated JOIN study_cards card ON card.id=rated.card_id
 UNION ALL
 SELECT 'flow', rated.sequence, rated.event_id, rated.item_id, rated.card_id, card.task_id,
 rated.kind, rated.at, rated.elapsed_ms, rated.rating, rated.first_seen, rated.mastered, rated.weak, rated.due_at, rated.algorithm
 FROM study_card_flow_events rated JOIN study_cards card ON card.id=rated.card_id WHERE rated.reverted_at IS NULL;
