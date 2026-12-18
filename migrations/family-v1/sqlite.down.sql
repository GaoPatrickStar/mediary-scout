-- Only through apply.mjs; requires archive and feature shutdown first.
DROP TRIGGER family_account_guard;
DROP TABLE family_share_operations;
DROP TABLE family_share_grants;
DROP TABLE family_memberships;
DROP INDEX family_storage_owner_key;
ALTER TABLE accounts DROP COLUMN is_disabled;
