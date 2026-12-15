-- account_uid identifies the owner of the backed-up timeline, including their reposts.
-- login_uid identifies the viewer whose session was used to read that timeline.
CREATE TABLE IF NOT EXISTS total_user (
  account_uid TEXT PRIMARY KEY,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS total_mblog (
  id TEXT PRIMARY KEY,
  account_uid TEXT NOT NULL,
  is_retweet INTEGER NOT NULL DEFAULT 0,
  is_article INTEGER NOT NULL DEFAULT 0,
  post_publish_at INTEGER NOT NULL,
  raw_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS archive_by_author_date ON total_mblog(account_uid, post_publish_at, id);

-- Plain text of visible archive content, populated on demand for keyword searches.
CREATE TABLE IF NOT EXISTS archive_search (
  post_id TEXT PRIMARY KEY REFERENCES total_mblog(id) ON DELETE CASCADE,
  account_uid TEXT NOT NULL,
  body TEXT NOT NULL,
  quote TEXT NOT NULL,
  article TEXT NOT NULL,
  quote_article TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS archived_quote ON total_mblog(json_extract(raw_json, '$.retweeted_status.id'))
  WHERE is_retweet = 1 AND json_extract(raw_json, '$.retweeted_status.longTextLoaded') = 1;

-- is_article covers only the outer post. Include possible article sources at any repost depth.
CREATE INDEX IF NOT EXISTS archived_article_posts ON total_mblog(account_uid, id)
  WHERE instr(raw_json, '"article"') > 0;

CREATE TABLE IF NOT EXISTS pending_detail (
  account_uid TEXT NOT NULL,
  post_id TEXT PRIMARY KEY REFERENCES total_mblog(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS backup_job (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  phase TEXT NOT NULL,
  config TEXT NOT NULL,
  login_uid TEXT,
  -- A multi-account job has one backup_target row per account.
  account_uid TEXT,
  export_progress TEXT,
  output_folder TEXT,
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_target (
  job_id TEXT NOT NULL REFERENCES backup_job(id) ON DELETE CASCADE,
  account_uid TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  stage TEXT NOT NULL,
  pages_committed INTEGER NOT NULL DEFAULT 0,
  added_posts INTEGER NOT NULL DEFAULT 0,
  details_completed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, account_uid)
);

CREATE INDEX IF NOT EXISTS target_by_account ON backup_target(account_uid, job_id);

CREATE TABLE IF NOT EXISTS backup_range (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL,
  account_uid TEXT NOT NULL,
  parent_id INTEGER REFERENCES backup_range(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  next_page INTEGER NOT NULL DEFAULT 1,
  initial_expected INTEGER,
  expected INTEGER,
  observed INTEGER NOT NULL DEFAULT 0,
  failed_items INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  day_progress TEXT NOT NULL DEFAULT '{}',
  issue TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (job_id, account_uid) REFERENCES backup_target(job_id, account_uid) ON DELETE CASCADE,
  UNIQUE (job_id, account_uid, start_date, end_date)
);

CREATE INDEX IF NOT EXISTS range_children ON backup_range(parent_id);
CREATE INDEX IF NOT EXISTS range_by_state ON backup_range(job_id, account_uid, state, end_date);
CREATE INDEX IF NOT EXISTS range_history ON backup_range(account_uid, end_date, start_date);

-- checked_at is the original first successful list response, never the time it was reused.
CREATE TABLE IF NOT EXISTS backup_range_check (
  account_uid TEXT NOT NULL,
  range_id INTEGER PRIMARY KEY REFERENCES backup_range(id) ON DELETE CASCADE,
  checked_at INTEGER,
  reused INTEGER NOT NULL DEFAULT 0,
  failure TEXT NOT NULL DEFAULT ''
);

-- A manual retry is an independent job. Link the source range to its latest retry.
CREATE TABLE IF NOT EXISTS backup_range_retry (
  account_uid TEXT NOT NULL,
  range_id INTEGER PRIMARY KEY REFERENCES backup_range(id) ON DELETE CASCADE,
  retry_job_id TEXT NOT NULL REFERENCES backup_job(id) ON DELETE CASCADE
);

-- Keep small daily totals after the larger ranges and their ID sets are retired.
CREATE TABLE IF NOT EXISTS backup_day (
  job_id TEXT NOT NULL,
  account_uid TEXT NOT NULL,
  date TEXT NOT NULL,
  expected INTEGER,
  observed INTEGER NOT NULL,
  PRIMARY KEY (job_id, account_uid, date),
  FOREIGN KEY (job_id, account_uid) REFERENCES backup_target(job_id, account_uid) ON DELETE CASCADE
) WITHOUT ROWID;

-- Only unfinished ranges need to retain the IDs observed across their pages.
CREATE TABLE IF NOT EXISTS backup_seen (
  account_uid TEXT NOT NULL,
  range_id INTEGER NOT NULL REFERENCES backup_range(id) ON DELETE CASCADE,
  post_id TEXT NOT NULL REFERENCES total_mblog(id),
  PRIMARY KEY (range_id, post_id)
) WITHOUT ROWID;

-- Deleting archived posts must not scan other accounts' unfinished pages for each post.
CREATE INDEX IF NOT EXISTS seen_by_post ON backup_seen(post_id);

CREATE TABLE IF NOT EXISTS backup_artifact (
  account_uid TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES backup_job(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  filename TEXT NOT NULL,
  archive_path TEXT NOT NULL,
  PRIMARY KEY (job_id, id)
);

-- A repost and its quoted post can each require both kinds of detail.
CREATE TABLE IF NOT EXISTS backup_detail (
  job_id TEXT NOT NULL,
  account_uid TEXT NOT NULL,
  post_id TEXT NOT NULL,
  depth INTEGER NOT NULL,
  long_text TEXT CHECK (long_text IN ('pending', 'completed', 'failed')),
  article TEXT CHECK (article IN ('pending', 'completed', 'failed')),
  PRIMARY KEY (job_id, account_uid, post_id, depth),
  FOREIGN KEY (job_id, account_uid) REFERENCES backup_target(job_id, account_uid) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS backup_detail_progress (
  job_id TEXT NOT NULL,
  account_uid TEXT NOT NULL,
  long_text_total INTEGER NOT NULL DEFAULT 0,
  long_text_completed INTEGER NOT NULL DEFAULT 0,
  long_text_failed INTEGER NOT NULL DEFAULT 0,
  article_total INTEGER NOT NULL DEFAULT 0,
  article_completed INTEGER NOT NULL DEFAULT 0,
  article_failed INTEGER NOT NULL DEFAULT 0,
  pending_posts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, account_uid),
  FOREIGN KEY (job_id, account_uid) REFERENCES backup_target(job_id, account_uid) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS backup_range_overview AS
SELECT r.account_uid, CASE WHEN json_valid(u.raw_json) THEN json_extract(u.raw_json, '$.screen_name') END AS screen_name,
       j.login_uid, r.start_date, r.end_date,
       CASE WHEN c.failure <> '' THEN '抓取失败' WHEN c.reused = 1 THEN '沿用历史结果'
         WHEN r.state = 'verified' THEN '已完成' WHEN r.state = 'limited' THEN '已完成，有差额'
         WHEN r.state = 'merged' THEN '分段汇总' WHEN r.state = 'split' THEN '分段抓取中'
         WHEN r.state = 'mismatch' THEN '抓取异常' WHEN r.next_page > 1 THEN '尚未读完'
         ELSE '待抓取' END AS status,
       r.expected, r.observed,
       datetime(c.checked_at / 1000, 'unixepoch', '+8 hours') AS checked_at_beijing,
       coalesce(c.reused, 0) AS reused, coalesce(nullif(c.failure, ''), r.issue) AS issue,
       r.job_id, r.id AS range_id, r.parent_id, r.state
FROM backup_range r
JOIN backup_job j ON j.id = r.job_id
LEFT JOIN backup_range_check c ON c.range_id = r.id
LEFT JOIN total_user u ON u.account_uid = r.account_uid;

