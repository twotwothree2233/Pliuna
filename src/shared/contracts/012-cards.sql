CREATE TABLE IF NOT EXISTS study_cards (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL, front TEXT NOT NULL, back TEXT NOT NULL,
 annotation_id TEXT, annotation_revision INTEGER, schedule TEXT NOT NULL,
 rating INTEGER, removed INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS card_annotation ON study_cards(annotation_id) WHERE removed=0;
CREATE INDEX IF NOT EXISTS card_task ON study_cards(task_id,removed);
CREATE TABLE IF NOT EXISTS study_rounds (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, pending TEXT NOT NULL,
 revision INTEGER NOT NULL, finished INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS current_round ON study_rounds(scope) WHERE finished=0;
CREATE TABLE IF NOT EXISTS study_ratings (
 item_id TEXT PRIMARY KEY, round_id TEXT NOT NULL REFERENCES study_rounds(id),
 card_id TEXT NOT NULL REFERENCES study_cards(id) ON DELETE CASCADE,
 at INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL, rating INTEGER NOT NULL,
 algorithm TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL,
 first_seen INTEGER NOT NULL, mastered INTEGER NOT NULL, weak INTEGER NOT NULL, due_at INTEGER NOT NULL,
 UNIQUE(round_id,card_id)
);
CREATE INDEX IF NOT EXISTS rating_date ON study_ratings(at);
CREATE INDEX IF NOT EXISTS rating_card ON study_ratings(card_id);
CREATE TABLE IF NOT EXISTS study_card_mistakes (
 card_id TEXT PRIMARY KEY REFERENCES study_cards(id) ON DELETE CASCADE,
 last_item TEXT NOT NULL, count INTEGER NOT NULL, state TEXT NOT NULL
);
