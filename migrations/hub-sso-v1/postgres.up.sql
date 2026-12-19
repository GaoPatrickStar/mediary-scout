CREATE TABLE IF NOT EXISTS account_external_identities (
  provider text NOT NULL CHECK (provider = 'hub'),
  external_subject text NOT NULL,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (provider, external_subject),
  UNIQUE (provider, account_id)
);
CREATE INDEX IF NOT EXISTS account_external_identities_account
  ON account_external_identities(account_id);
CREATE TABLE IF NOT EXISTS hub_schema_migrations (
  version text NOT NULL PRIMARY KEY,
  applied_at text NOT NULL
);
INSERT INTO hub_schema_migrations(version, applied_at)
VALUES ('hub-sso-v1', now()::text)
ON CONFLICT (version) DO NOTHING;
