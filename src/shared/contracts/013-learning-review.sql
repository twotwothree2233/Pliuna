CREATE TABLE IF NOT EXISTS study_mistakes (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, source_ref TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
 count INTEGER NOT NULL, last_at INTEGER NOT NULL, last_attempt_ref TEXT NOT NULL,
 UNIQUE(task_id,kind,source_ref)
);
CREATE TABLE IF NOT EXISTS study_mistake_events (
 attempt_id TEXT PRIMARY KEY, mistake_id TEXT NOT NULL REFERENCES study_mistakes(id) ON DELETE CASCADE,
 at INTEGER NOT NULL, prompt TEXT NOT NULL, response TEXT NOT NULL, correct TEXT, explanation TEXT, feedback_ref TEXT
);
CREATE INDEX IF NOT EXISTS mistake_history ON study_mistake_events(mistake_id,at);
CREATE INDEX IF NOT EXISTS mistake_list ON study_mistakes(task_id,state,last_at);
CREATE TABLE IF NOT EXISTS study_mistake_cards (
 card_id TEXT PRIMARY KEY REFERENCES study_cards(id) ON DELETE CASCADE,
 mistake_id TEXT NOT NULL REFERENCES study_mistakes(id) ON DELETE CASCADE, revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS study_card_drafts (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 source TEXT NOT NULL, model TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
 items TEXT NOT NULL, selected TEXT NOT NULL, approval_id TEXT NOT NULL, policy TEXT NOT NULL,
 reason TEXT NOT NULL, updated_at INTEGER NOT NULL, epoch TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS draft_source ON study_card_drafts(task_id,source) WHERE state NOT IN ('failed','discarded','denied');
CREATE TABLE IF NOT EXISTS study_card_origins (
 card_id TEXT PRIMARY KEY REFERENCES study_cards(id) ON DELETE CASCADE,
 draft_id TEXT NOT NULL REFERENCES study_card_drafts(id) ON DELETE CASCADE, item_id TEXT NOT NULL UNIQUE
);
INSERT OR IGNORE INTO study_mistakes
 SELECT old.card_id,card.task_id,'card',json_object('card_id',old.card_id),old.count,old.state,old.count,rated.at,old.last_item
 FROM study_card_mistakes old JOIN study_cards card ON card.id=old.card_id JOIN study_ratings rated ON rated.item_id=old.last_item;
INSERT OR IGNORE INTO study_mistake_events
 SELECT rated.item_id,book.id,rated.at,card.front,'评为「忘了」',card.back,NULL,NULL
 FROM study_ratings rated JOIN study_cards card ON card.id=rated.card_id JOIN study_mistakes book ON book.id=card.id WHERE rated.rating=1;
