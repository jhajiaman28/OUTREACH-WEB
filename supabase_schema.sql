-- Phase 1 Outreach Web App — Supabase PostgreSQL Schema
-- Run this ONCE in Supabase -> SQL Editor -> New Query -> Run

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO settings (key, value)
VALUES ('urgent_mode', 'false')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS callers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  gender TEXT NOT NULL CHECK (gender IN ('Male', 'Female')),
  segments TEXT[] NOT NULL DEFAULT ARRAY['General'],
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS contacts (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  gender TEXT NOT NULL DEFAULT 'Unknown' CHECK (gender IN ('Male', 'Female', 'Unknown')),
  segment TEXT NOT NULL DEFAULT 'General',
  batch TEXT NOT NULL DEFAULT '',
  is_priority BOOLEAN NOT NULL DEFAULT FALSE,
  is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  last_caller_id INTEGER REFERENCES callers(id) ON DELETE SET NULL,
  imported_history TEXT NOT NULL DEFAULT '',
  assigned_caller_id INTEGER REFERENCES callers(id) ON DELETE SET NULL,
  assigned_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS call_logs (
  id SERIAL PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  caller_id INTEGER REFERENCES callers(id) ON DELETE SET NULL,
  outcome TEXT NOT NULL CHECK (
    outcome IN ('Confirmed', 'Maybe', 'Busy/Outstation', 'No Answer', 'Not Interested')
  ),
  is_interested BOOLEAN NOT NULL DEFAULT FALSE,
  not_interested BOOLEAN NOT NULL DEFAULT FALSE,
  remove_from_group BOOLEAN NOT NULL DEFAULT FALSE,
  callback_time TEXT,
  callback_done BOOLEAN NOT NULL DEFAULT FALSE,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_contacts_pool ON contacts (is_archived, segment, gender, is_priority);
CREATE INDEX IF NOT EXISTS idx_contacts_assigned ON contacts (assigned_caller_id, assigned_date);
CREATE INDEX IF NOT EXISTS idx_call_logs_event_contact ON call_logs (event_id, contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_call_logs_callback ON call_logs (caller_id, callback_done) WHERE callback_time IS NOT NULL;
