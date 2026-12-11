-- Document Reader for lenders (services/readerAccess.js).
-- Lenders can read passports, Aadhaar, PAN, bank statements and ITRs with
-- our model as a free trial, later a subscription. Off until the Flyurdream
-- superadmin switches it on for a lender. Nothing a lender uploads is stored:
-- only the fact that a read happened, so it can be counted.

-- One row per lender who has ever been given access.
--   plan: 'trial' = limited to free_limit successful reads in total
--         'subscribed' = no limit
CREATE TABLE IF NOT EXISTS reader_access (
  account_id  uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  org_id      uuid NOT NULL REFERENCES organizations(id),
  enabled     boolean NOT NULL DEFAULT false,
  plan        text NOT NULL DEFAULT 'trial' CHECK (plan IN ('trial', 'subscribed')),
  free_limit  integer NOT NULL DEFAULT 25 CHECK (free_limit >= 0),
  updated_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- One row per successful read (a multi-file upload is one read).
CREATE TABLE IF NOT EXISTS reader_usage (
  id          bigserial PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  org_id      uuid NOT NULL REFERENCES organizations(id),
  doc_type    text NOT NULL,
  file_count  integer NOT NULL DEFAULT 1,
  seconds     numeric,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reader_usage_account_idx ON reader_usage (account_id, created_at DESC);
