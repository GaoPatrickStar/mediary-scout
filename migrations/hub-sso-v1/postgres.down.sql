DO $$
BEGIN
  IF to_regclass('hub_schema_migrations') IS NOT NULL THEN
    DELETE FROM hub_schema_migrations WHERE version = 'hub-sso-v1';
  END IF;
END $$;
DROP TABLE IF EXISTS account_external_identities;
