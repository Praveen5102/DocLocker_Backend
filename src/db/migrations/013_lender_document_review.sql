-- Staff can reject a lender's KYC document (blank image, wrong file...).
-- A rejected document stays on file for the record; the lender's KYC is
-- incomplete until they upload a replacement (services/lenderProfiles.js).

ALTER TABLE lender_documents
  ADD COLUMN rejected_at   timestamptz,
  ADD COLUMN rejected_by   text,
  ADD COLUMN reject_reason text,
  ADD COLUMN reject_note   text,
  ADD COLUMN replaced_by   uuid;
