CREATE TABLE IF NOT EXISTS total_user (
  author_uid TEXT PRIMARY KEY,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS total_mblog (
  id TEXT PRIMARY KEY,
  author_uid TEXT NOT NULL,
  is_retweet INTEGER NOT NULL DEFAULT 0,
  is_article INTEGER NOT NULL DEFAULT 0,
  post_publish_at INTEGER NOT NULL,
  raw_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS archive_by_author_date ON total_mblog(author_uid, post_publish_at, id);

CREATE INDEX IF NOT EXISTS archived_quote ON total_mblog(json_extract(raw_json, '$.retweeted_status.id'))
  WHERE is_retweet = 1 AND json_extract(raw_json, '$.retweeted_status.longTextLoaded') = 1;

CREATE TABLE IF NOT EXISTS pending_detail (
  post_id TEXT PRIMARY KEY REFERENCES total_mblog(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS backup_job (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  phase TEXT NOT NULL,
  config TEXT NOT NULL,
  account_uid TEXT,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_target (
  job_id TEXT NOT NULL REFERENCES backup_job(id) ON DELETE CASCADE,
  uid TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  stage TEXT NOT NULL,
  pages_committed INTEGER NOT NULL DEFAULT 0,
  added_posts INTEGER NOT NULL DEFAULT 0,
  details_completed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, uid)
);

CREATE TABLE IF NOT EXISTS backup_range (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  parent_id INTEGER REFERENCES backup_range(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  next_page INTEGER NOT NULL DEFAULT 1,
  expected INTEGER,
  observed INTEGER NOT NULL DEFAULT 0,
  issue TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (job_id, uid) REFERENCES backup_target(job_id, uid) ON DELETE CASCADE,
  UNIQUE (job_id, uid, start_date, end_date)
);

CREATE INDEX IF NOT EXISTS range_children ON backup_range(parent_id);
CREATE INDEX IF NOT EXISTS range_by_state ON backup_range(job_id, uid, state, end_date);

-- A manual retry is an independent job. Link the source range to its latest retry.
CREATE TABLE IF NOT EXISTS backup_range_retry (
  range_id INTEGER PRIMARY KEY REFERENCES backup_range(id) ON DELETE CASCADE,
  retry_job_id TEXT NOT NULL REFERENCES backup_job(id) ON DELETE CASCADE
);

-- Keep small daily totals after the larger ranges and their ID sets are retired.
CREATE TABLE IF NOT EXISTS backup_day (
  job_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  date TEXT NOT NULL,
  expected INTEGER,
  observed INTEGER NOT NULL,
  PRIMARY KEY (job_id, uid, date),
  FOREIGN KEY (job_id, uid) REFERENCES backup_target(job_id, uid) ON DELETE CASCADE
) WITHOUT ROWID;

-- Only unfinished ranges need to retain the IDs observed across their pages.
CREATE TABLE IF NOT EXISTS backup_seen (
  range_id INTEGER NOT NULL REFERENCES backup_range(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL REFERENCES total_mblog(id),
  PRIMARY KEY (range_id, post_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS backup_artifact (
  job_id TEXT NOT NULL REFERENCES backup_job(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  filename TEXT NOT NULL,
  archive_path TEXT NOT NULL,
  PRIMARY KEY (job_id, id)
);

-- A repost and its quoted post can each require both kinds of detail.
CREATE TABLE IF NOT EXISTS backup_detail (
  job_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  post_id TEXT NOT NULL,
  depth INTEGER NOT NULL,
  long_text TEXT CHECK (long_text IN ('pending', 'completed', 'failed')),
  article TEXT CHECK (article IN ('pending', 'completed', 'failed')),
  PRIMARY KEY (job_id, uid, post_id, depth),
  FOREIGN KEY (job_id, uid) REFERENCES backup_target(job_id, uid) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS backup_detail_progress (
  job_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  long_text_total INTEGER NOT NULL DEFAULT 0,
  long_text_completed INTEGER NOT NULL DEFAULT 0,
  long_text_failed INTEGER NOT NULL DEFAULT 0,
  article_total INTEGER NOT NULL DEFAULT 0,
  article_completed INTEGER NOT NULL DEFAULT 0,
  article_failed INTEGER NOT NULL DEFAULT 0,
  pending_posts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, uid),
  FOREIGN KEY (job_id, uid) REFERENCES backup_target(job_id, uid) ON DELETE CASCADE
) WITHOUT ROWID;

