-- apply.mjs owns BEGIN/COMMIT and reports uncertain commit outcomes.
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '10s';
CREATE TABLE IF NOT EXISTS family_schema_migrations (version text PRIMARY KEY, applied_at text NOT NULL);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS is_disabled boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS family_storage_owner_key ON connected_storages(id, account_id);
CREATE TABLE IF NOT EXISTS family_memberships (
  member_account_id text PRIMARY KEY REFERENCES accounts(id) ON DELETE RESTRICT,
  owner_account_id text NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  created_at text NOT NULL,
  CHECK (member_account_id <> owner_account_id),
  UNIQUE (owner_account_id, member_account_id)
);
CREATE INDEX IF NOT EXISTS family_memberships_owner ON family_memberships(owner_account_id, member_account_id);
CREATE TABLE IF NOT EXISTS family_share_grants (
  id uuid PRIMARY KEY,
  owner_account_id text NOT NULL,
  storage_id text NOT NULL,
  member_account_id text NOT NULL,
  grant_state text NOT NULL CHECK (grant_state IN ('active','revoked')),
  grant_version bigint NOT NULL CHECK (grant_version > 0),
  created_at text NOT NULL,
  updated_at text NOT NULL,
  UNIQUE (owner_account_id, storage_id, member_account_id),
  FOREIGN KEY (storage_id, owner_account_id) REFERENCES connected_storages(id, account_id) ON DELETE RESTRICT,
  FOREIGN KEY (owner_account_id, member_account_id) REFERENCES family_memberships(owner_account_id, member_account_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS family_share_grants_member ON family_share_grants(member_account_id, grant_state, id);
CREATE TABLE IF NOT EXISTS family_share_operations (
  id uuid PRIMARY KEY,
  actor_account_id text NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  operation_type text NOT NULL CHECK (operation_type IN ('share_grant','share_revoke','member_create','member_status')),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  grant_id uuid REFERENCES family_share_grants(id) ON DELETE RESTRICT,
  target_grant_version bigint CHECK (target_grant_version > 0),
  committed_grant_version bigint CHECK (committed_grant_version > 0),
  outcome text NOT NULL CHECK (outcome IN ('committed','not_committed')),
  changed boolean NOT NULL,
  error_code text,
  result_payload jsonb NOT NULL,
  completed_at text NOT NULL,
  UNIQUE (actor_account_id, operation_type, idempotency_key),
  CHECK ((outcome='committed' AND error_code IS NULL) OR (outcome='not_committed' AND error_code IS NOT NULL AND NOT changed)),
  CHECK (outcome <> 'committed' OR operation_type NOT IN ('share_grant','share_revoke') OR (grant_id IS NOT NULL AND committed_grant_version IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS family_share_operations_grant ON family_share_operations(grant_id, completed_at);
CREATE OR REPLACE FUNCTION family_validate_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM accounts WHERE id=NEW.owner_account_id AND is_owner) OR
     NOT EXISTS (SELECT 1 FROM accounts WHERE id=NEW.member_account_id AND NOT is_owner) THEN
    RAISE EXCEPTION 'family membership role constraint' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND (NEW.owner_account_id,NEW.member_account_id) IS DISTINCT FROM (OLD.owner_account_id,OLD.member_account_id) THEN
    RAISE EXCEPTION 'family membership identity immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION family_validate_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_owner AND NEW.is_disabled THEN
    RAISE EXCEPTION 'owner cannot be disabled' USING ERRCODE='23514';
  END IF;
  IF NEW.is_owner IS DISTINCT FROM OLD.is_owner AND EXISTS
     (SELECT 1 FROM family_memberships WHERE member_account_id=OLD.id OR owner_account_id=OLD.id) THEN
    RAISE EXCEPTION 'family account role immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION family_validate_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.grant_version<>1 OR NEW.grant_state<>'active' THEN
      RAISE EXCEPTION 'initial grant must be active version one' USING ERRCODE='23514';
    END IF;
  ELSE
    IF (NEW.id,NEW.owner_account_id,NEW.storage_id,NEW.member_account_id,NEW.created_at) IS DISTINCT FROM
       (OLD.id,OLD.owner_account_id,OLD.storage_id,OLD.member_account_id,OLD.created_at) THEN
      RAISE EXCEPTION 'grant identity immutable' USING ERRCODE='23514';
    END IF;
    IF (NEW.grant_state=OLD.grant_state AND NEW.grant_version<>OLD.grant_version) OR
       (NEW.grant_state<>OLD.grant_state AND (OLD.grant_version=9223372036854775807 OR NEW.grant_version<>OLD.grant_version+1)) THEN
      RAISE EXCEPTION 'grant version must reflect state change' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS family_membership_guard ON family_memberships;
CREATE TRIGGER family_membership_guard BEFORE INSERT OR UPDATE ON family_memberships FOR EACH ROW EXECUTE FUNCTION family_validate_membership();
DROP TRIGGER IF EXISTS family_account_guard ON accounts;
CREATE TRIGGER family_account_guard BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION family_validate_account();
DROP TRIGGER IF EXISTS family_grant_guard ON family_share_grants;
CREATE TRIGGER family_grant_guard BEFORE INSERT OR UPDATE ON family_share_grants FOR EACH ROW EXECUTE FUNCTION family_validate_grant();
INSERT INTO family_schema_migrations(version,applied_at) VALUES ('family-v1',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ON CONFLICT(version) DO NOTHING;
