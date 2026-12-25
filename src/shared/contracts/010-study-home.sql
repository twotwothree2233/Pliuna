CREATE TABLE IF NOT EXISTS study_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), coverage INTEGER NOT NULL, revision INTEGER NOT NULL, preferences TEXT NOT NULL
);
INSERT OR IGNORE INTO study_settings VALUES(1,CAST(unixepoch('subsec')*1000 AS INTEGER),0,'{}');
CREATE TABLE IF NOT EXISTS study_plans (
 id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
 date TEXT NOT NULL, timezone TEXT NOT NULL, title TEXT NOT NULL, minutes INTEGER,
 done INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
 target TEXT
);
CREATE INDEX IF NOT EXISTS study_plan_day ON study_plans(date,timezone,removed);
CREATE TABLE IF NOT EXISTS study_sessions (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, activity TEXT NOT NULL, sequence INTEGER NOT NULL, boundary INTEGER NOT NULL, ended INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS study_intervals (
 session_id TEXT NOT NULL REFERENCES study_sessions(id) ON DELETE CASCADE,
 sequence INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, PRIMARY KEY(session_id,sequence)
);
CREATE INDEX IF NOT EXISTS study_intervals_time ON study_intervals(start,end);
