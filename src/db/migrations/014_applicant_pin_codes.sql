-- Proof of ownership before an applicant PIN is set or changed.
-- A PIN can only be created (first visit, after a staff reset, or "forgot
-- PIN") with a one-time code:
--   kind 'email' -> 6 digits emailed to the address on the application,
--                   valid 10 minutes
--   kind 'setup' -> 8 characters made by staff and passed to the student
--                   (WhatsApp / phone), valid 48 hours
-- Only an HMAC of the code is kept. One live code per kind per student;
-- five wrong tries delete it. Keyed like applicant_pins, so it covers
-- Railway and Drive students alike.
CREATE TABLE IF NOT EXISTS applicant_pin_codes (
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  student_key  text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('email', 'setup')),
  code_hash    text NOT NULL,
  expires_at   timestamptz NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,
  sent_at      timestamptz NOT NULL DEFAULT now(),
  created_by   text,
  PRIMARY KEY (org_id, student_key, kind)
);

-- Repeated lockouts get longer: 15 minutes, 1 hour, 24 hours, then the PIN
-- stays locked until it is reset with a code. Cleared by a correct PIN or a
-- new PIN.
ALTER TABLE applicant_pins ADD COLUMN IF NOT EXISTS lock_level integer NOT NULL DEFAULT 0;
