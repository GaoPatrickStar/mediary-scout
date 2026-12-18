-- Transaction and repeat guard are owned by apply.mjs, not this file.
ALTER TABLE accounts ADD COLUMN is_disabled integer NOT NULL DEFAULT 0 CHECK (is_disabled IN (0,1));
CREATE UNIQUE INDEX family_storage_owner_key ON connected_storages(id,account_id);
CREATE TABLE family_memberships (
 member_account_id text PRIMARY KEY REFERENCES accounts(id) ON DELETE RESTRICT,
 owner_account_id text NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
 created_at text NOT NULL,
 CHECK(member_account_id<>owner_account_id), UNIQUE(owner_account_id,member_account_id)
);
CREATE INDEX family_memberships_owner ON family_memberships(owner_account_id,member_account_id);
CREATE TABLE family_share_grants (
 id text NOT NULL PRIMARY KEY,
 owner_account_id text NOT NULL, storage_id text NOT NULL, member_account_id text NOT NULL,
 grant_state text NOT NULL CHECK(grant_state IN ('active','revoked')),
 grant_version integer NOT NULL CHECK(typeof(grant_version)='integer' AND grant_version>0),
 created_at text NOT NULL, updated_at text NOT NULL,
 UNIQUE(owner_account_id,storage_id,member_account_id),
 FOREIGN KEY(storage_id,owner_account_id) REFERENCES connected_storages(id,account_id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_account_id,member_account_id) REFERENCES family_memberships(owner_account_id,member_account_id) ON DELETE RESTRICT
);
CREATE INDEX family_share_grants_member ON family_share_grants(member_account_id,grant_state,id);
CREATE TABLE family_share_operations (
 id text NOT NULL PRIMARY KEY, actor_account_id text NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
 operation_type text NOT NULL CHECK(operation_type IN ('share_grant','share_revoke','member_create','member_status')),
 idempotency_key text NOT NULL CHECK(length(idempotency_key) BETWEEN 16 AND 128 AND idempotency_key NOT GLOB '*[^A-Za-z0-9_-]*'),
 request_digest text NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
 grant_id text REFERENCES family_share_grants(id) ON DELETE RESTRICT,
 target_grant_version integer CHECK(target_grant_version IS NULL OR (typeof(target_grant_version)='integer' AND target_grant_version>0)),
 committed_grant_version integer CHECK(committed_grant_version IS NULL OR (typeof(committed_grant_version)='integer' AND committed_grant_version>0)),
 outcome text NOT NULL CHECK(outcome IN ('committed','not_committed')),
 changed integer NOT NULL CHECK(changed IN (0,1)), error_code text,
 result_payload text NOT NULL CHECK(json_valid(result_payload)), completed_at text NOT NULL,
 UNIQUE(actor_account_id,operation_type,idempotency_key),
 CHECK((outcome='committed' AND error_code IS NULL) OR (outcome='not_committed' AND error_code IS NOT NULL AND changed=0)),
 CHECK(outcome<>'committed' OR operation_type NOT IN ('share_grant','share_revoke') OR (grant_id IS NOT NULL AND committed_grant_version IS NOT NULL))
);
CREATE INDEX family_share_operations_grant ON family_share_operations(grant_id,completed_at);
CREATE TRIGGER family_membership_insert_guard BEFORE INSERT ON family_memberships BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM accounts WHERE id=NEW.owner_account_id AND is_owner=1) OR
 NOT EXISTS(SELECT 1 FROM accounts WHERE id=NEW.member_account_id AND is_owner=0)
 THEN RAISE(ABORT,'family membership role constraint') END;
END;
CREATE TRIGGER family_membership_update_guard BEFORE UPDATE ON family_memberships BEGIN
 SELECT CASE WHEN NEW.owner_account_id<>OLD.owner_account_id OR NEW.member_account_id<>OLD.member_account_id
 THEN RAISE(ABORT,'family membership identity immutable') END;
END;
CREATE TRIGGER family_account_guard BEFORE UPDATE ON accounts BEGIN
 SELECT CASE WHEN NEW.is_owner=1 AND NEW.is_disabled=1 THEN RAISE(ABORT,'owner cannot be disabled') END;
 SELECT CASE WHEN NEW.is_owner<>OLD.is_owner AND EXISTS(SELECT 1 FROM family_memberships WHERE member_account_id=OLD.id OR owner_account_id=OLD.id)
 THEN RAISE(ABORT,'family account role immutable') END;
END;
CREATE TRIGGER family_grant_insert_guard BEFORE INSERT ON family_share_grants BEGIN
 SELECT CASE WHEN NEW.grant_version<>1 OR NEW.grant_state<>'active' THEN RAISE(ABORT,'initial grant must be active version one') END;
END;
CREATE TRIGGER family_grant_update_guard BEFORE UPDATE ON family_share_grants BEGIN
 SELECT CASE WHEN NEW.id<>OLD.id OR NEW.owner_account_id<>OLD.owner_account_id OR NEW.storage_id<>OLD.storage_id OR NEW.member_account_id<>OLD.member_account_id OR NEW.created_at<>OLD.created_at
 THEN RAISE(ABORT,'grant identity immutable') END;
 SELECT CASE WHEN (NEW.grant_state=OLD.grant_state AND NEW.grant_version<>OLD.grant_version) OR
 (NEW.grant_state<>OLD.grant_state AND (OLD.grant_version=9223372036854775807 OR NEW.grant_version<>OLD.grant_version+1))
 THEN RAISE(ABORT,'grant version must reflect state change') END;
END;
