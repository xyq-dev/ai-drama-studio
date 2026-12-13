-- Operator personal ownership anchors.
-- Additive. Does not update project.owner_account_id and does not claim historical works.
-- Existing LEGACY / legacy-owner rows stay the unclaimed bucket. New operator works use a
-- separate creator_account row (ownership_kind staff_personal or bootstrap_operator).
-- Those rows are not creator logins: password_hash is not a verifier, and the directory
-- excludes them. No down migration. Forward-fix only. Do not run this against production
-- from the development environment.

ALTER TABLE creator_account ADD COLUMN ownership_kind text NOT NULL DEFAULT 'creator';
ALTER TABLE creator_account ADD CONSTRAINT creator_account_ownership_kind_check
  CHECK (ownership_kind IN ('creator', 'staff_personal', 'bootstrap_operator', 'legacy'));

UPDATE creator_account
   SET ownership_kind = 'legacy'
 WHERE status = 'LEGACY' OR username = 'legacy-owner';

ALTER TABLE creator_account ADD COLUMN staff_id uuid;
ALTER TABLE creator_account
  ADD CONSTRAINT creator_account_staff_id_fkey
  FOREIGN KEY (staff_id) REFERENCES staff_account(id);
CREATE UNIQUE INDEX creator_account_staff_id_uidx
  ON creator_account (staff_id) WHERE staff_id IS NOT NULL;
