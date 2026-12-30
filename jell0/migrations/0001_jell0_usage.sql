-- jell0 Workers AI usage and spend caps.
-- Apply on the owner's word, from jell0/:
--   npx wrangler d1 migrations apply jell0 --remote
-- The Worker also runs CREATE TABLE IF NOT EXISTS on first use, so a deploy
-- that lands before this migration still records usage.

CREATE TABLE IF NOT EXISTS jell0_usage (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  hour_utc TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  key_id TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  estimated INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS jell0_usage_hour ON jell0_usage(hour_utc);
CREATE INDEX IF NOT EXISTS jell0_usage_day ON jell0_usage(day_utc);
CREATE INDEX IF NOT EXISTS jell0_usage_key_hour ON jell0_usage(key_id, hour_utc);

CREATE TABLE IF NOT EXISTS jell0_spend (
  kind TEXT NOT NULL,
  bucket TEXT NOT NULL,
  usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, bucket)
);
