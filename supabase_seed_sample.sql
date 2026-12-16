-- Optional Sample Data for Safe Testing (10 Contacts, 4 Callers, 1 Event)
-- Run this in Supabase SQL Editor AFTER supabase_schema.sql to test the app safely.
-- You can delete sample rows later or clear tables before importing your real list.

INSERT INTO events (name, is_active)
SELECT 'Dec Sample Event', TRUE
WHERE NOT EXISTS (SELECT 1 FROM events WHERE is_active = TRUE);

INSERT INTO callers (name, gender, segments, is_active)
VALUES
  ('Aarav (Test)', 'Male', ARRAY['General', 'GSVM'], TRUE),
  ('Rohan (Test)', 'Male', ARRAY['GSVM'], TRUE),
  ('Priya (Test)', 'Female', ARRAY['General', 'GSVM'], TRUE),
  ('Sneha (Test)', 'Female', ARRAY['GSVM'], TRUE)
ON CONFLICT (name) DO NOTHING;

INSERT INTO contacts (name, phone, gender, segment, is_priority, imported_history)
VALUES
  ('Ananya Verma', '9000000001', 'Female', 'GSVM', TRUE, 'Nov Event: Interested, had ward posting'),
  ('Meera Singh', '9000000002', 'Female', 'GSVM', FALSE, 'Oct Event: Confirmed and attended'),
  ('Kavya Mishra', '9000000003', 'Female', 'General', TRUE, ''),
  ('Neha Gupta', '9000000004', 'Female', 'General', FALSE, 'Nov Event: No Answer twice'),
  ('Siddharth Yadav', '9000000005', 'Male', 'GSVM', TRUE, 'Nov Event: Busy, asked to call next event'),
  ('Karan Tiwari', '9000000006', 'Male', 'GSVM', FALSE, ''),
  ('Vikram Joshi', '9000000007', 'Male', 'General', TRUE, 'Oct Event: Maybe, outstation'),
  ('Arjun Patel', '9000000008', 'Male', 'General', FALSE, ''),
  ('Unknown Lead 1', '9000000009', 'Unknown', 'GSVM', FALSE, 'Joined WhatsApp group Dec 10'),
  ('Unknown Lead 2', '9000000010', 'Unknown', 'General', FALSE, '')
ON CONFLICT (phone) DO NOTHING;
