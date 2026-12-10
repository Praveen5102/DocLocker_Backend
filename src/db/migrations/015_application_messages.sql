-- Messages on an application: a formal, permanent record per student, in
-- separate channels (see services/messages.js for who sees which):
--   'student'  -> the student and the company's staff
--   'lender'   -> staff and ONE lender the application is shared with
--                 (lender = that lender's account name; one thread each)
--   'internal' -> staff only
-- Messages are never edited or deleted. The text is encrypted at rest with
-- the data key (purpose 'messages'). Keyed by company + student key, like
-- applicant_pins, so it covers Railway and Drive students alike.
CREATE TABLE IF NOT EXISTS application_messages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  student_key  text NOT NULL,
  channel      text NOT NULL CHECK (channel IN ('student', 'lender', 'internal')),
  lender       text NOT NULL DEFAULT '',
  kind         text NOT NULL CHECK (kind IN ('message', 'query', 'document_request', 'status', 'decision')),
  body         bytea NOT NULL,
  author_name  text NOT NULL,
  author_role  text NOT NULL,
  author_id    text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS application_messages_thread
  ON application_messages (org_id, student_key, channel, lender, created_at);

-- How far each person has read a thread: unread counts and "seen by".
-- reader: 'acct:<account id>' for staff and lenders, 'student' for the applicant.
CREATE TABLE IF NOT EXISTS application_message_reads (
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  student_key   text NOT NULL,
  channel       text NOT NULL,
  lender        text NOT NULL DEFAULT '',
  reader        text NOT NULL,
  reader_name   text NOT NULL,
  reader_role   text NOT NULL,
  last_read_at  timestamptz NOT NULL,
  PRIMARY KEY (org_id, student_key, channel, lender, reader)
);
