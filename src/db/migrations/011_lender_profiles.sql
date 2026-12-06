-- Lender KYC: who the lender contact is, which branch, what they cover, and
-- their ID / authorisation documents (services/lenderProfiles.js).
-- The bank (lender name) and email stay on the lender's account row.

CREATE TABLE lender_profiles (
  account_id     uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  org_id         uuid NOT NULL REFERENCES organizations(id),
  contact_name   text,
  designation    text,
  branch_name    text,
  city           text,
  branch_address text,
  mobile         text,
  landline       text,
  lender_code    text,
  products       jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes          text,
  updated_by     text,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- ID card, business card, authorisation letter...: encrypted in the bucket,
-- like student documents. A removed document is marked, not erased.
CREATE TABLE lender_documents (
  id             uuid PRIMARY KEY,
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  org_id         uuid NOT NULL REFERENCES organizations(id),
  kind           text NOT NULL CHECK (kind IN ('employee_id', 'business_card', 'authorisation_letter', 'other')),
  file_name      text NOT NULL,
  mime_type      text NOT NULL,
  size_bytes     bigint NOT NULL,
  storage_key    text NOT NULL,
  sha256         text NOT NULL,
  uploaded_by    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  backed_up_at   timestamptz,
  backup_file_id text
);
CREATE INDEX lender_documents_account_idx ON lender_documents (account_id) WHERE deleted_at IS NULL;
