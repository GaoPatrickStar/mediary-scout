-- apply.mjs owns BEGIN/COMMIT; archive before removing family data.
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '10s';
-- Archive first. This removes only the new family data; old progress remains.
DROP TRIGGER IF EXISTS family_account_guard ON accounts;
DROP TABLE IF EXISTS family_share_operations;
DROP TABLE IF EXISTS family_share_grants;
DROP TABLE IF EXISTS family_memberships;
DROP FUNCTION IF EXISTS family_validate_grant();
DROP FUNCTION IF EXISTS family_validate_account();
DROP FUNCTION IF EXISTS family_validate_membership();
DROP INDEX IF EXISTS family_storage_owner_key;
ALTER TABLE accounts DROP COLUMN IF EXISTS is_disabled;
CREATE TABLE IF NOT EXISTS family_schema_migrations (version text PRIMARY KEY, applied_at text NOT NULL);
DELETE FROM family_schema_migrations WHERE version='family-v1';
