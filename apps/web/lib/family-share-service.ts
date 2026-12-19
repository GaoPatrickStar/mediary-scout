import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { hashPassword, VIRTUAL_EMBY_SETTING_KEYS } from "@media-track/workflow";
import { getFamilyStore, TransactionFailure } from "./family-share-store";
import type { FamilySql } from "./family-share-store";
import { fingerprintEmbyMasterToken } from "./family-share-token";
import type {
  ApiErrorCategory, FamilyGrant, FamilyGrantList, FamilyMember, FamilyMemberList,
  FamilyMutationResult, FamilyOperationResult, OperationType,
  RevokeRequestPayload, SetMemberStatusPayload, CreateMemberPayload, FamilyGrantTargetPayload,
} from "./family-share-types";

export interface HubGrantMember {
  id: string;
  username: string;
  name: string;
  enabled: boolean;
}

export class FamilyServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly category: ApiErrorCategory,
    message: string,
    public readonly operation: FamilyOperationResult | null = null,
  ) {
    super(message);
    this.name = "FamilyServiceError";
  }
}

type Row = Record<string, unknown>;
type Account = { id: string; isOwner: boolean; isDisabled: boolean };
type MutationContext = { actorId: string; type: OperationType; key: string; requestId: string; digest: string };
const MAX_VERSION = 9223372036854775807n;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9_-]{16,128}$/;
const TYPES: readonly OperationType[] = ["share_grant", "share_revoke", "member_create", "member_status"];
const BATCH_SIZE = 100;
const GRANT_COLUMNS = `g.id, g.owner_account_id, g.storage_id, g.member_account_id,
  g.grant_state, CAST(g.grant_version AS TEXT) AS grant_version, g.created_at, g.updated_at`;
const OP_COLUMNS = `o.id, o.actor_account_id, o.operation_type, o.request_digest,
  o.grant_id, CAST(o.target_grant_version AS TEXT) AS target_grant_version,
  CAST(o.committed_grant_version AS TEXT) AS committed_grant_version,
  o.outcome, o.changed, o.error_code, o.result_payload, o.completed_at`;

function error(status: number, code: string, category: ApiErrorCategory, message: string): FamilyServiceError {
  return new FamilyServiceError(status, code, category, message);
}
function unavailable(): FamilyServiceError {
  return error(503, "AUTHORIZATION_UNAVAILABLE", "unavailable", "家庭授权暂不可用。");
}
function notFound(): FamilyServiceError {
  return error(404, "RESOURCE_NOT_FOUND", "authorization", "资源不存在或不可访问。");
}
function validation(): never {
  throw error(400, "VALIDATION_FAILED", "validation", "请求字段不符合要求。");
}
function identifier(value: string, uuid = false): void {
  if (typeof value !== "string" || !(uuid ? UUID : ID).test(value)) validation();
}
function version(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > MAX_VERSION) validation();
  return value;
}
function dbVersion(value: unknown): string {
  // Do not accept a Number that may already have lost BIGINT precision.
  if (typeof value !== "string" && typeof value !== "bigint") throw unavailable();
  const result = String(value);
  if (!/^[1-9][0-9]{0,18}$/.test(result) || BigInt(result) > MAX_VERSION) throw unavailable();
  return result;
}
function text(value: unknown): string {
  if (typeof value !== "string") throw unavailable();
  return value;
}
function boolean(value: unknown): boolean {
  if (value === true || value === 1n || value === 1) return true;
  if (value === false || value === 0n || value === 0) return false;
  throw unavailable();
}
function strictBody(body: unknown, fields: readonly string[]): asserts body is Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) validation();
  const object = body as Record<string, unknown>;
  const keys = Object.keys(object);
  if (keys.length !== fields.length || fields.some((field) => !Object.prototype.hasOwnProperty.call(object, field)) ||
      keys.some((key) => !fields.includes(key)) || Buffer.byteLength(JSON.stringify(object), "utf8") > 16_384) validation();
}
function validateKey(key: string): void {
  if (typeof key !== "string" || !KEY.test(key)) {
    throw error(400, "IDEMPOTENCY_KEY_REQUIRED", "validation", "需要有效的幂等键。");
  }
}
function operationType(type: OperationType): void { if (!TYPES.includes(type)) validation(); }
function placeholders(count: number, offset = 0): string {
  return Array.from({ length: count }, (_, index) => `$${index + offset + 1}`).join(", ");
}
function sorted(values: readonly string[]): string[] { return [...new Set(values)].sort(); }
function chunks<T>(values: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < values.length; start += BATCH_SIZE) batches.push(values.slice(start, start + BATCH_SIZE));
  return batches;
}
function lock(tx: FamilySql): string { return tx.dialect === "postgres" ? " FOR UPDATE" : ""; }
function orderedId(tx: FamilySql, column: string): string {
  // Match JS's ASCII identifier ordering across batches regardless of DB locale.
  return `${column} COLLATE ${tx.dialect === "postgres" ? '"C"' : "BINARY"}`;
}
function account(row: Row): Account {
  return { id: text(row.id), isOwner: boolean(row.is_owner), isDisabled: boolean(row.is_disabled) };
}
function member(row: Row): FamilyMember {
  return { memberId: text(row.id), username: text(row.username), isDisabled: boolean(row.is_disabled), createdAt: text(row.created_at) };
}
function grant(row: Row): FamilyGrant {
  const state = text(row.grant_state);
  if (state !== "active" && state !== "revoked") throw unavailable();
  return {
    grantId: text(row.id), ownerId: text(row.owner_account_id), storageId: text(row.storage_id),
    memberId: text(row.member_account_id), grantState: state, grantVersion: dbVersion(row.grant_version),
    createdAt: text(row.created_at), updatedAt: text(row.updated_at),
  };
}
function unknownOperation(requestId: string, type: OperationType): FamilyOperationResult {
  return {
    requestId, operationId: null, operationType: type, grantId: null, targetGrantVersion: null,
    committedGrantVersion: null, grantVersion: null, outcome: "unknown", changed: null,
    errorCode: null, completedAt: null,
  };
}
function uncommitted(context: MutationContext, code: string): FamilyOperationResult {
  return { ...unknownOperation(context.requestId, context.type), outcome: "not_committed", changed: false, errorCode: code };
}
function operation(row: Row, requestId: string): FamilyOperationResult {
  const type = text(row.operation_type) as OperationType;
  if (!TYPES.includes(type)) throw unavailable();
  const outcome = text(row.outcome);
  if (outcome !== "committed" && outcome !== "not_committed") throw unavailable();
  const committedVersion = row.committed_grant_version == null ? null : dbVersion(row.committed_grant_version);
  return {
    requestId, operationId: text(row.id), operationType: type,
    grantId: row.grant_id == null ? null : text(row.grant_id),
    targetGrantVersion: row.target_grant_version == null ? null : dbVersion(row.target_grant_version),
    committedGrantVersion: committedVersion, grantVersion: committedVersion, outcome,
    changed: boolean(row.changed), errorCode: row.error_code == null ? null : text(row.error_code),
    completedAt: text(row.completed_at),
  };
}
function mutationResult(result: FamilyOperationResult): FamilyMutationResult {
  if (result.outcome !== "committed" || !result.operationId || !result.grantId ||
      !result.committedGrantVersion || !result.grantVersion || result.changed === null ||
      !result.completedAt || result.errorCode !== null) throw unavailable();
  return {
    requestId: result.requestId, operationId: result.operationId, operationType: result.operationType,
    grantId: result.grantId, targetGrantVersion: result.targetGrantVersion,
    committedGrantVersion: result.committedGrantVersion, grantVersion: result.grantVersion,
    outcome: "committed", changed: result.changed, errorCode: null, completedAt: result.completedAt,
  };
}
function isMissingSchemaTable(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const code = "code" in cause ? String(cause.code) : "";
  const message = "message" in cause ? String(cause.message) : "";
  return code === "42P01" || (code === "SQLITE_ERROR" &&
    /^no such table: (?:main\.)?family_schema_migrations$/.test(message));
}
async function authorizationRead<T>(fn: (tx: FamilySql) => Promise<T>): Promise<T> {
  try { return await getFamilyStore().read(fn); }
  catch (cause) { if (cause instanceof FamilyServiceError) throw cause; throw unavailable(); }
}

/** Only an explicit absent table/version means old mode; connectivity failures fail closed. */
export async function isFamilySchemaReady(): Promise<boolean> {
  return authorizationRead(probeSchema);
}
async function probeSchema(tx: FamilySql): Promise<boolean> {
  // PostgreSQL marks even a READ ONLY transaction aborted on a missing-table
  // error. A savepoint permits the legacy accounts query in the SAME deadline.
  await tx.query("SAVEPOINT family_schema_probe");
  let ready: boolean;
  try {
    ready = (await tx.query("SELECT version FROM family_schema_migrations WHERE version = $1", ["family-v1"])).length === 1;
  } catch (cause) {
    if (!isMissingSchemaTable(cause)) throw cause;
    await tx.query("ROLLBACK TO SAVEPOINT family_schema_probe");
    ready = false;
  }
  await tx.query("RELEASE SAVEPOINT family_schema_probe");
  return ready;
}
async function requireSchema(tx: FamilySql): Promise<void> {
  if ((await tx.query("SELECT version FROM family_schema_migrations WHERE version = $1", ["family-v1"])).length !== 1) {
    throw unavailable();
  }
}
async function currentAccount(tx: FamilySql, id: string, schemaReady = true): Promise<Account | null> {
  const disabled = schemaReady ? "is_disabled" : `${tx.dialect === "postgres" ? "false" : "0"} AS is_disabled`;
  const row = (await tx.query(`SELECT id, is_owner, ${disabled} FROM accounts WHERE id = $1`, [id]))[0];
  return row ? account(row) : null;
}
function enabled(value: Account | undefined | null): Account {
  if (!value) throw error(401, "UNAUTHENTICATED", "authentication", "请先登录。");
  if (value.isDisabled) throw error(401, "ACCOUNT_DISABLED", "authentication", "账号已停用。");
  return value;
}
function owner(value: Account | undefined | null): Account {
  const actor = enabled(value);
  if (!actor.isOwner) throw error(403, "OWNER_REQUIRED", "authorization", "仅拥有者可执行此操作。");
  return actor;
}

export async function getFamilyAccount(accountId: string): Promise<Account | null> {
  identifier(accountId);
  return authorizationRead(async (tx) => currentAccount(tx, accountId, await probeSchema(tx)));
}
export async function familyMembership(accountId: string): Promise<{ ownerId: string } | null> {
  identifier(accountId);
  return authorizationRead(async (tx) => {
    if (!await probeSchema(tx)) return null;
    const row = (await tx.query("SELECT owner_account_id FROM family_memberships WHERE member_account_id = $1", [accountId]))[0];
    return row ? { ownerId: text(row.owner_account_id) } : null;
  });
}

async function lockAccounts(tx: FamilySql, ids: readonly string[]): Promise<Map<string, Account>> {
  const accounts = new Map<string, Account>();
  for (const batch of chunks(sorted(ids))) {
    const rows = await tx.query(`SELECT id, is_owner, is_disabled FROM accounts
      WHERE id IN (${placeholders(batch.length)}) ORDER BY ${orderedId(tx, "id")}${lock(tx)}`, batch);
    for (const row of rows) { const value = account(row); accounts.set(value.id, value); }
  }
  return accounts;
}
async function lockStorages(tx: FamilySql, ids: readonly string[]): Promise<Map<string, string>> {
  const storages = new Map<string, string>();
  for (const batch of chunks(sorted(ids))) {
    const rows = await tx.query(`SELECT id, account_id FROM connected_storages
      WHERE id IN (${placeholders(batch.length)}) ORDER BY ${orderedId(tx, "id")}${lock(tx)}`, batch);
    for (const row of rows) storages.set(text(row.id), text(row.account_id));
  }
  return storages;
}
async function lockMemberships(tx: FamilySql, ids: readonly string[]): Promise<Map<string, string>> {
  const memberships = new Map<string, string>();
  for (const batch of chunks(sorted(ids))) {
    const rows = await tx.query(`SELECT member_account_id, owner_account_id FROM family_memberships
      WHERE member_account_id IN (${placeholders(batch.length)}) ORDER BY ${orderedId(tx, "member_account_id")}${lock(tx)}`, batch);
    for (const row of rows) memberships.set(text(row.member_account_id), text(row.owner_account_id));
  }
  return memberships;
}
function familyTarget(accounts: Map<string, Account>, actorId: string, memberId: string): void {
  const target = accounts.get(memberId);
  if (!target || target.isOwner || memberId === actorId) throw notFound();
}
function digest(type: OperationType, path: string, body: Row): string {
  // Every caller constructs a fixed-field, fixed-order body; path identifiers are never repaired.
  return createHash("sha256").update(JSON.stringify({ operationType: type, path, body })).digest("hex");
}
function context(actorId: string, key: string, requestId: string, type: OperationType, path: string, body: Row): MutationContext {
  identifier(actorId);
  validateKey(key);
  return { actorId, key, requestId, type, digest: digest(type, path, body) };
}
async function findReplay(tx: FamilySql, ctx: MutationContext): Promise<Row | null> {
  const row = (await tx.query(`SELECT ${OP_COLUMNS} FROM family_share_operations o
    WHERE o.actor_account_id = $1 AND o.operation_type = $2 AND o.idempotency_key = $3`,
  [ctx.actorId, ctx.type, ctx.key]))[0];
  if (!row) return null;
  if (text(row.request_digest) !== ctx.digest) {
    throw error(409, "IDEMPOTENCY_CONFLICT", "conflict", "幂等键已用于不同请求。");
  }
  const result = operation(row, ctx.requestId);
  if (result.outcome === "not_committed") {
    const code = result.errorCode ?? "OPERATION_NOT_COMMITTED";
    const conflict = ["GRANT_VERSION_CONFLICT", "USERNAME_CONFLICT", "FAMILY_RELATION_CONFLICT", "GRANT_VERSION_EXHAUSTED", "IDEMPOTENCY_CONFLICT"].includes(code);
    throw new FamilyServiceError(conflict ? 409 : 503, code, conflict ? "conflict" : "unavailable", "历史操作未提交。", result);
  }
  return row;
}
function replayMember(row: Row): FamilyMember {
  const payload: unknown = typeof row.result_payload === "string" ? JSON.parse(row.result_payload) : row.result_payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw unavailable();
  const value = payload as Row;
  return { memberId: text(value.memberId), username: text(value.username), isDisabled: boolean(value.isDisabled), createdAt: text(value.createdAt) };
}
async function recordOperation(
  tx: FamilySql, ctx: MutationContext, payload: FamilyMember | null,
  details: { grantId: string | null; targetVersion: string | null; committedVersion: string | null; changed: boolean },
): Promise<FamilyOperationResult> {
  const result: FamilyOperationResult = {
    requestId: ctx.requestId, operationId: randomUUID(), operationType: ctx.type, grantId: details.grantId,
    targetGrantVersion: details.targetVersion, committedGrantVersion: details.committedVersion,
    grantVersion: details.committedVersion, outcome: "committed", changed: details.changed,
    errorCode: null, completedAt: new Date().toISOString(),
  };
  const jsonParameter = tx.dialect === "postgres" ? "$12::jsonb" : "$12";
  await tx.query(`INSERT INTO family_share_operations
    (id, actor_account_id, operation_type, idempotency_key, request_digest, grant_id,
     target_grant_version, committed_grant_version, outcome, changed, error_code, result_payload, completed_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, ${jsonParameter}, $13)`,
  [result.operationId, ctx.actorId, ctx.type, ctx.key, ctx.digest, details.grantId,
    details.targetVersion, details.committedVersion, "committed", details.changed, null,
    JSON.stringify(payload ?? mutationResult(result)), result.completedAt]);
  return result;
}
async function mutationTransaction<T>(ctx: MutationContext, fn: (tx: FamilySql) => Promise<T>): Promise<T> {
  try {
    return await getFamilyStore().transaction(async (tx) => {
      await requireSchema(tx);
      if (tx.dialect === "postgres") {
        // Transaction-level, database-persistent concurrency control, before any row locks.
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify([ctx.actorId, ctx.type, ctx.key])]);
      }
      return fn(tx);
    });
  } catch (failure) {
    const cause = failure instanceof TransactionFailure ? failure.cause : failure;
    if (failure instanceof TransactionFailure && failure.outcome === "unknown") {
      throw new FamilyServiceError(503, "OPERATION_OUTCOME_UNKNOWN", "unavailable", "操作结果尚无法确认，请复用原幂等键查询。", unknownOperation(ctx.requestId, ctx.type));
    }
    if (cause instanceof FamilyServiceError) {
      if (cause.operation || !["validation", "conflict"].includes(cause.category)) throw cause;
      throw new FamilyServiceError(cause.status, cause.code, cause.category, cause.message, uncommitted(ctx, cause.code));
    }
    if (isMissingSchemaTable(cause)) throw unavailable();
    // Only the store's confirmed rollback/explicit BEGIN rejection establishes not_committed.
    const confirmed = failure instanceof TransactionFailure && failure.outcome === "not_committed";
    const code = confirmed ? "OPERATION_NOT_COMMITTED" : "OPERATION_OUTCOME_UNKNOWN";
    throw new FamilyServiceError(503, code, "unavailable", confirmed ? "操作未提交，可复用原幂等键重试。" : "操作结果尚无法确认，请复用原幂等键查询。",
      confirmed ? uncommitted(ctx, code) : unknownOperation(ctx.requestId, ctx.type));
  }
}

export async function listFamilyMembers(actorId: string): Promise<FamilyMemberList> {
  identifier(actorId);
  return authorizationRead(async (tx) => {
    await requireSchema(tx);
    owner(await currentAccount(tx, actorId));
    const rows = await tx.query(`SELECT a.id, a.username, a.is_disabled, a.created_at
      FROM family_memberships m JOIN accounts a ON a.id = m.member_account_id
      WHERE m.owner_account_id = $1 AND a.is_owner = $2 ORDER BY a.id`, [actorId, false]);
    return { items: rows.map(member) };
  });
}

export async function createFamilyMember(
  actorId: string, key: string, requestId: string, body: CreateMemberPayload, digestSecret: string,
): Promise<FamilyMember> {
  validateKey(key);
  strictBody(body, ["username", "password"]);
  const { username, password } = body;
  if (typeof username !== "string" || Array.from(username).length < 2 || Array.from(username).length > 128 ||
      username.trim() !== username || /[\u0000-\u001f\u007f-\u009f]/.test(username) ||
      typeof password !== "string" || Array.from(password).length < 6 || Array.from(password).length > 1024) validation();
  if (typeof digestSecret !== "string" || digestSecret.length === 0) throw unavailable();
  const passwordDigest = createHmac("sha256", digestSecret).update(password).digest("hex");
  const ctx = context(actorId, key, requestId, "member_create", "/api/family/members", { username, passwordHmac: passwordDigest });
  // Scrypt is deliberately outside all database transactions. Never call registerAccount.
  const passwordHash = await hashPassword(password);
  const memberId = `acct_${randomBytes(12).toString("hex")}`;
  return mutationTransaction(ctx, async (tx) => {
    const accounts = await lockAccounts(tx, [actorId, memberId]);
    owner(accounts.get(actorId));
    const replay = await findReplay(tx, ctx);
    if (replay) return replayMember(replay);
    const now = new Date().toISOString();
    const row = (await tx.query(`INSERT INTO accounts
      (id, username, password_hash, group_id, is_owner, is_disabled, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (username) DO NOTHING
      RETURNING id, username, is_disabled, created_at`, [memberId, username, passwordHash, null, false, false, now]))[0];
    if (!row) throw error(409, "USERNAME_CONFLICT", "conflict", "用户名已存在。");
    await tx.query("INSERT INTO family_memberships (member_account_id, owner_account_id, created_at) VALUES ($1, $2, $3)", [memberId, actorId, now]);
    const result = member(row);
    await recordOperation(tx, ctx, result, { grantId: null, targetVersion: null, committedVersion: null, changed: true });
    return result;
  });
}

export async function setFamilyMemberStatus(
  actorId: string, key: string, requestId: string, memberId: string, body: SetMemberStatusPayload,
): Promise<FamilyMember> {
  return (await setFamilyMemberStatusWithOutcome(actorId, key, requestId, memberId, body)).member;
}

/** Internal post-commit metadata is never part of the frozen Member HTTP DTO. */
export async function setFamilyMemberStatusWithOutcome(
  actorId: string, key: string, requestId: string, memberId: string, body: SetMemberStatusPayload,
): Promise<{ member: FamilyMember; replayed: boolean; revokedFingerprint: string | null }> {
  validateKey(key);
  identifier(memberId);
  strictBody(body, ["isDisabled"]);
  if (typeof body.isDisabled !== "boolean") validation();
  const ctx = context(actorId, key, requestId, "member_status", `/api/family/members/${memberId}`, { isDisabled: body.isDisabled });
  const rotatedToken = randomBytes(24).toString("hex");
  return mutationTransaction(ctx, async (tx) => {
    const accounts = await lockAccounts(tx, [actorId, memberId]);
    owner(accounts.get(actorId));
    const replay = await findReplay(tx, ctx);
    if (replay) return { member: replayMember(replay), replayed: true, revokedFingerprint: null };
    familyTarget(accounts, actorId, memberId);
    const memberships = await lockMemberships(tx, [memberId]);
    if (memberships.get(memberId) !== actorId) throw notFound();
    const changed = accounts.get(memberId)!.isDisabled !== body.isDisabled;
    const priorToken = body.isDisabled
      ? (await tx.query("SELECT value FROM account_settings WHERE account_id=$1 AND key=$2", [memberId, VIRTUAL_EMBY_SETTING_KEYS.token]))[0]?.value
      : null;
    const revokedFingerprint = fingerprintEmbyMasterToken(priorToken);
    const row = (await tx.query(`UPDATE accounts SET is_disabled = $1 WHERE id = $2 AND is_owner = $3
      RETURNING id, username, is_disabled, created_at`, [body.isDisabled, memberId, false]))[0];
    if (!row) throw notFound();
    if (body.isDisabled) {
      await tx.query("DELETE FROM sessions WHERE account_id = $1", [memberId]);
      await tx.query(`INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3)
        ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value`, [memberId, VIRTUAL_EMBY_SETTING_KEYS.token, rotatedToken]);
    }
    const result = member(row);
    await recordOperation(tx, ctx, result, { grantId: null, targetVersion: null, committedVersion: null, changed });
    return { member: result, replayed: false, revokedFingerprint };
  });
}

export async function listFamilyGrants(actorId: string): Promise<FamilyGrantList> {
  identifier(actorId);
  return authorizationRead(async (tx) => {
    await requireSchema(tx);
    owner(await currentAccount(tx, actorId));
    const rows = await tx.query(`SELECT ${GRANT_COLUMNS} FROM family_share_grants g
      WHERE g.owner_account_id = $1 ORDER BY g.id`, [actorId]);
    return { items: rows.map(grant) };
  });
}
export async function getFamilyGrant(actorId: string, grantId: string): Promise<FamilyGrant> {
  identifier(actorId); identifier(grantId, true);
  return authorizationRead(async (tx) => {
    await requireSchema(tx);
    const actor = enabled(await currentAccount(tx, actorId));
    const row = (await tx.query(`SELECT ${GRANT_COLUMNS} FROM family_share_grants g
      JOIN family_memberships m ON m.member_account_id = g.member_account_id AND m.owner_account_id = g.owner_account_id
      JOIN connected_storages s ON s.id = g.storage_id AND s.account_id = g.owner_account_id
      WHERE g.id = $1 AND ${actor.isOwner ? "g.owner_account_id" : "g.member_account_id"} = $2`, [grantId, actorId]))[0];
    if (!row) throw notFound();
    return grant(row);
  });
}
export async function getViewerFamilyGrants(viewerId: string): Promise<FamilyGrant[]> {
  identifier(viewerId);
  return authorizationRead(async (tx) => {
    const ready = await probeSchema(tx);
    const actor = enabled(await currentAccount(tx, viewerId, ready));
    if (!ready) return []; // Explicit old single-user/independent mode, not a DB-error fallback.
    await requireSchema(tx);
    const rows = await tx.query(`SELECT ${GRANT_COLUMNS} FROM family_share_grants g
      JOIN family_memberships m ON m.member_account_id = g.member_account_id AND m.owner_account_id = g.owner_account_id
      JOIN connected_storages s ON s.id = g.storage_id AND s.account_id = g.owner_account_id
      WHERE ${actor.isOwner ? "g.owner_account_id" : "g.member_account_id"} = $1 ORDER BY g.id`, [viewerId]);
    return rows.map(grant);
  });
}

async function relationGrant(tx: FamilySql, ownerId: string, storageId: string, memberId: string): Promise<FamilyGrant | null> {
  const row = (await tx.query(`SELECT ${GRANT_COLUMNS} FROM family_share_grants g
    WHERE g.owner_account_id = $1 AND g.storage_id = $2 AND g.member_account_id = $3${lock(tx)}`, [ownerId, storageId, memberId]))[0];
  return row ? grant(row) : null;
}
async function changeGrant(
  tx: FamilySql, current: FamilyGrant, expected: string | null, desired: "active" | "revoked",
): Promise<{ grant: FamilyGrant; changed: boolean }> {
  if (expected !== current.grantVersion) throw error(409, "GRANT_VERSION_CONFLICT", "conflict", "授权版本已变化，请刷新后使用新幂等键。");
  if (current.grantState === desired) return { grant: current, changed: false };
  if (BigInt(current.grantVersion) === MAX_VERSION) throw error(409, "GRANT_VERSION_EXHAUSTED", "conflict", "授权版本已达上限。");
  const row = (await tx.query(`UPDATE family_share_grants AS g
    SET grant_state = $1, grant_version = grant_version + 1, updated_at = $2
    WHERE g.id = $3 AND g.owner_account_id = $4 AND g.grant_version = $5
      AND g.grant_state = $6 AND g.grant_version < $7
    RETURNING id, owner_account_id, storage_id, member_account_id, grant_state,
      CAST(grant_version AS TEXT) AS grant_version, created_at, updated_at`,
  [desired, new Date().toISOString(), current.grantId, current.ownerId, current.grantVersion, current.grantState, String(MAX_VERSION)]))[0];
  if (!row) throw error(409, "GRANT_VERSION_CONFLICT", "conflict", "授权版本已变化，请刷新后使用新幂等键。");
  return { grant: grant(row), changed: true };
}
async function authorizeRelation(tx: FamilySql, accounts: Map<string, Account>, actorId: string, storageId: string, memberId: string): Promise<void> {
  familyTarget(accounts, actorId, memberId);
  const storages = await lockStorages(tx, [storageId]);
  if (storages.get(storageId) !== actorId) throw notFound();
  const memberships = await lockMemberships(tx, [memberId]);
  if (memberships.get(memberId) !== actorId) throw notFound();
}

async function ensureHubAccountInGrantTx(tx: FamilySql, ownerId: string, member: HubGrantMember): Promise<string> {
  if (!member.enabled) throw error(409, "HUB_MEMBER_UNAVAILABLE", "conflict", "该 HUB 成员不存在或已停用。");
  const ready = await tx.query("SELECT version FROM hub_schema_migrations WHERE version = $1", ["hub-sso-v1"]);
  if (ready.length !== 1) throw unavailable();
  const existing = (await tx.query(
    "SELECT account_id FROM account_external_identities WHERE provider = $1 AND external_subject = $2",
    ["hub", member.id],
  ))[0];
  const now = new Date().toISOString();
  if (existing) {
    const accountId = text(existing.account_id);
    await tx.query("UPDATE accounts SET is_disabled = $1 WHERE id = $2 AND is_owner = $3", [false, accountId, false]);
    return accountId;
  }
  let username = member.username.trim();
  if (Array.from(username).length < 2 || Array.from(username).length > 128 || /[\u0000-\u001f\u007f]/.test(username)) username = `hub_${member.id}`;
  const clash = await tx.query("SELECT id FROM accounts WHERE username = $1", [username]);
  if (clash.length > 0) username = `hub_${member.id}`.slice(0, 128);
  const accountId = `acct_${randomBytes(12).toString("hex")}`;
  await tx.query(`INSERT INTO accounts (id, username, password_hash, group_id, is_owner, is_disabled, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`, [accountId, username, "!hub-sso", null, false, false, now]);
  await tx.query(`INSERT INTO account_external_identities (provider, external_subject, account_id, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5)`, ["hub", member.id, accountId, now, now]);
  await tx.query("INSERT INTO family_memberships (member_account_id, owner_account_id, created_at) VALUES ($1, $2, $3)", [accountId, ownerId, now]);
  return accountId;
}

export async function grantFamilyStorage(
  actorId: string, key: string, requestId: string, body: FamilyGrantTargetPayload, hubMember?: HubGrantMember,
): Promise<FamilyMutationResult> {
  validateKey(key);
  const isHub = "hubUserId" in body;
  strictBody(body, isHub ? ["storageId", "hubUserId", "expectedGrantVersion"] : ["storageId", "memberId", "expectedGrantVersion"]);
  identifier(body.storageId);
  if (!isHub) identifier(body.memberId);
  const expected = body.expectedGrantVersion === null ? null : version(body.expectedGrantVersion);
  const ctx = context(actorId, key, requestId, "share_grant", "/api/family/grants",
    isHub ? { storageId: body.storageId, hubUserId: body.hubUserId, expectedGrantVersion: expected }
      : { storageId: body.storageId, memberId: body.memberId, expectedGrantVersion: expected });
  return mutationTransaction(ctx, async (tx) => {
    const replay = await findReplay(tx, ctx);
    if (replay) return mutationResult(operation(replay, requestId));
    const actor = owner(await currentAccount(tx, actorId));
    let memberId: string;
    if (isHub) {
      const hub = hubMember && hubMember.id === body.hubUserId ? hubMember : null;
      if (!hub || !hub.enabled) throw error(409, "HUB_MEMBER_UNAVAILABLE", "conflict", "该 HUB 成员不存在或已停用。");
      memberId = await ensureHubAccountInGrantTx(tx, actor.id, hub);
    } else {
      memberId = body.memberId;
    }
    const accounts = await lockAccounts(tx, [actorId, memberId]);
    owner(accounts.get(actorId));
    await authorizeRelation(tx, accounts, actorId, body.storageId, memberId);
    let current = await relationGrant(tx, actorId, body.storageId, memberId);
    let created = false;
    if (!current) {
      if (expected !== null) throw error(409, "GRANT_VERSION_CONFLICT", "conflict", "首次授权版本必须为空。");
      const now = new Date().toISOString();
      const inserted = await tx.query(`INSERT INTO family_share_grants
        (id, owner_account_id, storage_id, member_account_id, grant_state, grant_version, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (owner_account_id, storage_id, member_account_id) DO NOTHING RETURNING id`,
      [randomUUID(), actorId, body.storageId, memberId, "active", "1", now, now]);
      created = inserted.length === 1;
      current = await relationGrant(tx, actorId, body.storageId, memberId);
      if (!current) throw unavailable();
    }
    const change = created ? { grant: current, changed: true } : await changeGrant(tx, current, expected, "active");
    const result = await recordOperation(tx, ctx, null, {
      grantId: change.grant.grantId, targetVersion: expected,
      committedVersion: change.grant.grantVersion, changed: change.changed,
    });
    return mutationResult(result);
  });
}
export async function revokeFamilyGrant(
  actorId: string, key: string, requestId: string, grantId: string, body: RevokeRequestPayload,
): Promise<{ result: FamilyMutationResult; replayed: boolean }> {
  validateKey(key);
  identifier(grantId, true);
  strictBody(body, ["expectedGrantVersion"]);
  const expected = version(body.expectedGrantVersion);
  const ctx = context(actorId, key, requestId, "share_revoke", `/api/family/grants/${grantId}/revoke`, { expectedGrantVersion: expected });
  return mutationTransaction(ctx, async (tx) => {
    // Discovery only: immutable relation IDs are used to acquire the global lock order.
    // No authorization decision or version check is made from this unlocked row.
    const discovered = (await tx.query(`SELECT g.id, g.member_account_id, g.storage_id FROM family_share_grants g
      WHERE g.id = $1 AND g.owner_account_id = $2`, [grantId, actorId]))[0];
    const memberId = discovered ? text(discovered.member_account_id) : null;
    const accounts = await lockAccounts(tx, memberId ? [actorId, memberId] : [actorId]);
    owner(accounts.get(actorId));
    const replay = await findReplay(tx, ctx);
    if (replay) return { result: mutationResult(operation(replay, requestId)), replayed: true };
    if (!discovered || !memberId) throw notFound();
    const storageId = text(discovered.storage_id);
    await authorizeRelation(tx, accounts, actorId, storageId, memberId);
    const current = await relationGrant(tx, actorId, storageId, memberId);
    if (!current || current.grantId !== text(discovered.id)) throw notFound();
    const change = await changeGrant(tx, current, expected, "revoked");
    const result = await recordOperation(tx, ctx, null, {
      grantId: current.grantId, targetVersion: expected, committedVersion: change.grant.grantVersion, changed: change.changed,
    });
    return { result: mutationResult(result), replayed: false };
  });
}

export async function getFamilyOperationByKey(
  actorId: string, type: OperationType, key: string, requestId: string,
): Promise<FamilyOperationResult> {
  identifier(actorId); operationType(type); validateKey(key);
  return authorizationRead(async (tx) => {
    await requireSchema(tx);
    owner(await currentAccount(tx, actorId));
    const row = (await tx.query(`SELECT ${OP_COLUMNS} FROM family_share_operations o
      WHERE o.actor_account_id = $1 AND o.operation_type = $2 AND o.idempotency_key = $3`, [actorId, type, key]))[0];
    return row ? operation(row, requestId) : unknownOperation(requestId, type);
  });
}
export async function getFamilyOperation(actorId: string, id: string, requestId: string): Promise<FamilyOperationResult> {
  identifier(actorId); identifier(id, true);
  return authorizationRead(async (tx) => {
    await requireSchema(tx);
    owner(await currentAccount(tx, actorId));
    const row = (await tx.query(`SELECT ${OP_COLUMNS} FROM family_share_operations o WHERE o.id = $1 AND o.actor_account_id = $2`, [id, actorId]))[0];
    if (!row) throw notFound();
    return operation(row, requestId);
  });
}

function validateSnapshots(grants: readonly FamilyGrant[]): FamilyGrant[] {
  const byId = new Map<string, FamilyGrant>();
  for (const snapshot of grants) {
    identifier(snapshot.grantId, true); identifier(snapshot.ownerId); identifier(snapshot.memberId); identifier(snapshot.storageId);
    version(snapshot.grantVersion);
    if (snapshot.grantState !== "active") throw error(403, "SHARE_REVOKED", "authorization", "共享授权已失效。");
    const prior = byId.get(snapshot.grantId);
    if (prior && (prior.ownerId !== snapshot.ownerId || prior.memberId !== snapshot.memberId ||
        prior.storageId !== snapshot.storageId || prior.grantVersion !== snapshot.grantVersion)) throw notFound();
    byId.set(snapshot.grantId, snapshot);
  }
  return [...byId.values()].sort((a, b) => a.grantId < b.grantId ? -1 : a.grantId > b.grantId ? 1 : 0);
}
function checkSnapshot(actor: Account, snapshot: FamilyGrant, current: FamilyGrant | undefined): void {
  if (!current || current.ownerId !== snapshot.ownerId || current.memberId !== snapshot.memberId || current.storageId !== snapshot.storageId ||
      (actor.isOwner ? current.ownerId !== actor.id : current.memberId !== actor.id)) throw notFound();
  if (current.grantState !== "active" || current.grantVersion !== snapshot.grantVersion) {
    throw error(403, "SHARE_REVOKED", "authorization", "共享授权已失效，请重新获取授权。");
  }
}

/** All batches share ONE read deadline, including pool/SQLite queue wait. */
export async function assertFamilyGrantsCurrent(viewerId: string, grants: readonly FamilyGrant[]): Promise<void> {
  identifier(viewerId);
  const snapshots = validateSnapshots(grants);
  if (snapshots.length === 0) {
    // Old independent viewers have no shared grants, but their account must still be enabled.
    enabled(await getFamilyAccount(viewerId));
    return;
  }
  await authorizationRead(async (tx) => {
    await requireSchema(tx);
    const actor = enabled(await currentAccount(tx, viewerId));
    for (const batch of chunks(snapshots)) {
      const rows = await tx.query(`SELECT ${GRANT_COLUMNS}, a.is_owner AS owner_role, a.is_disabled AS owner_disabled,
        ma.is_owner AS member_role, ma.is_disabled AS member_disabled
        FROM family_share_grants g
        JOIN accounts a ON a.id = g.owner_account_id
        JOIN accounts ma ON ma.id = g.member_account_id
        JOIN family_memberships m ON m.member_account_id = g.member_account_id AND m.owner_account_id = g.owner_account_id
        JOIN connected_storages s ON s.id = g.storage_id AND s.account_id = g.owner_account_id
        WHERE g.id IN (${placeholders(batch.length)})`, batch.map((snapshot) => snapshot.grantId));
      const current = new Map(rows.map((row) => [text(row.id), row]));
      for (const snapshot of batch) {
        const row = current.get(snapshot.grantId);
        checkSnapshot(actor, snapshot, row ? grant(row) : undefined);
        if (!row || !boolean(row.owner_role) || boolean(row.member_role) || boolean(row.owner_disabled)) throw notFound();
        if (!actor.isOwner && boolean(row.member_disabled)) throw error(401, "ACCOUNT_DISABLED", "authentication", "账号已停用。");
      }
    }
  });
}

/** Lock/recheck and the caller's parameterized progress SQL use exactly the SAME transaction. */
export async function withFamilyProgressTransaction<T>(
  viewerId: string, grants: readonly FamilyGrant[], fn: (tx: FamilySql) => Promise<T>,
): Promise<T> {
  identifier(viewerId);
  const snapshots = validateSnapshots(grants);
  if (snapshots.length === 0) throw notFound();
  try {
    return await getFamilyStore().transaction(async (tx) => {
      await requireSchema(tx);
      const accounts = await lockAccounts(tx, [viewerId, ...snapshots.flatMap((snapshot) => [snapshot.ownerId, snapshot.memberId])]);
      const actor = enabled(accounts.get(viewerId));
      const storages = await lockStorages(tx, snapshots.map((snapshot) => snapshot.storageId));
      const memberships = await lockMemberships(tx, snapshots.map((snapshot) => snapshot.memberId));
      const current = new Map<string, FamilyGrant>();
      for (const batch of chunks(snapshots)) {
        const rows = await tx.query(`SELECT ${GRANT_COLUMNS} FROM family_share_grants g
          WHERE g.id IN (${placeholders(batch.length)}) ORDER BY g.id${lock(tx)}`, batch.map((snapshot) => snapshot.grantId));
        for (const row of rows) { const value = grant(row); current.set(value.grantId, value); }
      }
      for (const snapshot of snapshots) {
        checkSnapshot(actor, snapshot, current.get(snapshot.grantId));
        const owningAccount = accounts.get(snapshot.ownerId);
        const memberAccount = accounts.get(snapshot.memberId);
        if (!owningAccount || !owningAccount.isOwner || owningAccount.isDisabled || !memberAccount || memberAccount.isOwner ||
            storages.get(snapshot.storageId) !== snapshot.ownerId || memberships.get(snapshot.memberId) !== snapshot.ownerId) throw notFound();
        if (!actor.isOwner && memberAccount.isDisabled) throw error(401, "ACCOUNT_DISABLED", "authentication", "账号已停用。");
      }
      // The caller must also resolve the actual media owner/storage and write viewerId
      // as progress.account_id using this tx. No network/password work belongs here.
      return fn(tx);
    });
  } catch (failure) {
    if (failure instanceof TransactionFailure) {
      if (failure.outcome === "not_committed" && failure.cause instanceof FamilyServiceError) throw failure.cause;
      const code = failure.outcome === "unknown" ? "OPERATION_OUTCOME_UNKNOWN" : "OPERATION_NOT_COMMITTED";
      throw error(503, code, "unavailable", failure.outcome === "unknown" ? "进度提交结果无法确认。" : "进度未提交。");
    }
    if (failure instanceof FamilyServiceError) throw failure;
    throw unavailable();
  }
}
