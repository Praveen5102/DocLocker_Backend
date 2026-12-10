-- In-app notifications: "something happened that you should know about",
-- with a link to the page where it happened (services/notifications.js).
-- One row per person told. Made from audit-log events, so every role hears
-- about what concerns them: staff, lenders and the student.
--   recipient: 'acct:<account id>' for staff and lenders,
--              'student:<student key>' for the applicant
--   org_id:    the company the student (or lender) belongs to, so a
--              notification never crosses into another company
--   title/body: encrypted with the data key (purpose 'notifications'),
--              since they name the student
--   link:      where a click goes, e.g. {"to":"student","studentKey":"...","tab":"messages"}
CREATE TABLE IF NOT EXISTS notifications (
  id           bigserial PRIMARY KEY,
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  recipient    text NOT NULL,
  type         text NOT NULL,
  student_key  text,
  title        bytea NOT NULL,
  body         bytea,
  link         jsonb,
  -- Repeats of the same thing (five uploads in a row) fold into one row:
  -- same group_key, still unread -> count goes up instead of a new row.
  group_key    text,
  count        integer NOT NULL DEFAULT 1,
  actor_name   text NOT NULL DEFAULT '',
  actor_role   text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  read_at      timestamptz
);
CREATE INDEX IF NOT EXISTS notifications_recipient
  ON notifications (recipient, id DESC);
CREATE INDEX IF NOT EXISTS notifications_unread
  ON notifications (recipient) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS notifications_student
  ON notifications (org_id, student_key);
