DELETE FROM hub_schema_migrations WHERE version = 'hub-sso-v1';
DROP TABLE IF EXISTS account_external_identities;
