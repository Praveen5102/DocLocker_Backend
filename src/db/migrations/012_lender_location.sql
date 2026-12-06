-- Lender branch location, picked on a map in the lender form: the pin
-- (latitude / longitude) and the branch PIN code.
ALTER TABLE lender_profiles
  ADD COLUMN latitude  double precision,
  ADD COLUMN longitude double precision,
  ADD COLUMN pincode   text;
