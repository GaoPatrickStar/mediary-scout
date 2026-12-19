DROP INDEX IF EXISTS account_external_identities_account;
DROP TABLE IF EXISTS account_external_identities;
CREATE TABLE IF NOT EXISTS hub_schema_migrations (
  version text NOT NULL PRIMARY KEY,
  applied_at text NOT NULL
);
DELETE FROM hub_schema_migrations WHERE version = 'hub-sso-v1';
