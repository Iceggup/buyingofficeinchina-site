-- Buying Office in China — D1 schema
-- Run with:  npx wrangler d1 execute buyingofficeinchina --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS inquiries (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  company           TEXT NOT NULL,
  name              TEXT NOT NULL,
  email             TEXT NOT NULL,
  whatsapp          TEXT,
  country           TEXT NOT NULL,
  category          TEXT NOT NULL,
  specification     TEXT NOT NULL,
  quantity          TEXT NOT NULL,
  destination_port  TEXT NOT NULL,
  delivery_window   TEXT,
  order_frequency   TEXT,
  inspection_needed TEXT,
  notes             TEXT,
  ip                TEXT,
  ip_country        TEXT,
  user_agent        TEXT,
  status            TEXT NOT NULL DEFAULT 'new',
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_inquiries_created ON inquiries (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inquiries_email   ON inquiries (email);

-- Lightweight cookieless pageview log for the daily digest.
-- One row per HTML page view; no personal data, no cookies.
CREATE TABLE IF NOT EXISTS pageviews (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            TEXT NOT NULL DEFAULT (datetime('now')),
  path          TEXT NOT NULL,
  country       TEXT,
  referrer      TEXT,
  visitor_hash  TEXT
);

CREATE INDEX IF NOT EXISTS idx_pageviews_ts ON pageviews (ts DESC);

-- Optional: a short internal note column for the first reply
-- ALTER TABLE inquiries ADD COLUMN first_reply_at TEXT;
