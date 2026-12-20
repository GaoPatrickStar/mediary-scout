import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { VIRTUAL_EMBY_SETTING_KEYS, ensureVirtualEmbyToken } from "@media-track/workflow";
import { getFamilyStore, type FamilySql } from "./family-share-store";
import { cancelFamilyViewerStreams } from "./family-share-streams";
import { fingerprintEmbyMasterToken } from "./family-share-token";
import type { ApiErrorCategory, HubMemberInfo, HubMemberList } from "./family-share-types";
import { getSessionSecret, getWorkflowRepository } from "./workflow-runtime";

export const HUB_STATE_COOKIE = "mt_hub_state";
export const HUB_STATE_MAX_AGE = 600;
const HUB_TIMEOUT_MS = 5000;

export class HubSsoError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly category: ApiErrorCategory,
    message: string,
  ) {
    super(message);
    this.name = "HubSsoError";
  }
}

export interface HubSsoConfig {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  syncIntervalSeconds: number;
}

export interface HubIdentity {
  id: string;
  username: string;
  name: string;
  enabled: boolean;
  revision: number;
}

interface HubStatePayload {
  state: string;
  verifier: string;
  next: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务尚未配置。");
  return value;
}

export function isHubSsoEnabled(): boolean {
  return process.env.MEDIA_TRACK_HUB_SSO_ENABLED === "1";
}

export function isOwnerFallbackEnabled(): boolean {
  return process.env.HUB_SSO_OWNER_FALLBACK !== "0";
}

export function getHubSsoConfig(redirectUriOverride?: string): HubSsoConfig {
  const redirect = process.env.HUB_SSO_REDIRECT_URI?.trim() || redirectUriOverride?.trim() || "https://scout.haydenlg.com/api/auth/hub/callback";
  let redirectUri: string;
  try {
    const parsed = new URL(redirect);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("invalid");
    redirectUri = parsed.toString();
  } catch {
    throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录回调配置无效。");
  }
  const secondsRaw = Number(process.env.HUB_SSO_SYNC_INTERVAL_SECONDS ?? "15");
  const syncIntervalSeconds = Number.isFinite(secondsRaw) && secondsRaw >= 5 && secondsRaw <= 55 ? Math.floor(secondsRaw) : 15;
  return {
    baseUrl: required("HUB_SSO_BASE_URL").replace(/\/+$/, ""),
    clientId: required("HUB_SSO_CLIENT_ID"),
    clientSecret: required("HUB_SSO_CLIENT_SECRET"),
    redirectUri,
    syncIntervalSeconds,
  };
}

async function hubRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const config = getHubSsoConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HUB_TIMEOUT_MS);
  try {
    const response = await fetch(`${config.baseUrl}${path}`, {
      ...init,
      headers: {
        accept: "application/json",
        authorization: "Basic " + Buffer.from(config.clientId + ":" + config.clientSecret, "utf8").toString("base64"),
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      if (response.status === 403) throw new HubSsoError(403, "HUB_MEMBER_DISABLED", "authorization", "HUB 账号不可用。");
      if ([400, 401, 409, 410].includes(response.status)) throw new HubSsoError(401, "HUB_AUTH_FAILED", "authentication", "HUB 登录校验失败。");
      throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务暂时不可用。");
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof HubSsoError) throw error;
    throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务暂时不可用。");
  } finally {
    clearTimeout(timer);
  }
}

export function randomHubState(): HubStatePayload & { challenge: string } {
  const state = randomBytes(24).toString("hex");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const nextRaw = "/";
  return { state, verifier, next: nextRaw, challenge };
}

export function safeNextPath(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || /[\u0000-\u001f\u007f]/.test(raw)) return "/";
  if (raw.length > 512) return "/";
  return raw;
}

export async function sealHubState(payload: HubStatePayload): Promise<string> {
  const secret = await getSessionSecret();
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export async function openHubState(value: string | undefined): Promise<HubStatePayload | null> {
  if (!value) return null;
  const [body, sig] = value.split(".");
  if (!body || !sig) return null;
  try {
    const secret = await getSessionSecret();
    const expected = createHmac("sha256", secret).update(body).digest("base64url");
    if (sig.length !== expected.length) return null;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
    if (diff !== 0) return null;
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<HubStatePayload>;
    if (typeof parsed.state !== "string" || typeof parsed.verifier !== "string" || typeof parsed.next !== "string") return null;
    return { state: parsed.state, verifier: parsed.verifier, next: safeNextPath(parsed.next) };
  } catch {
    return null;
  }
}

export function hubStartUrl(config: HubSsoConfig, challenge: string, state: string): string {
  const url = new URL(`${config.baseUrl}/sso/scout/authorize`);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

function validIdentity(value: unknown): HubIdentity | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.sub !== "string" || typeof row.username !== "string" || typeof row.displayName !== "string" || typeof row.enabled !== "boolean") return null;
  return {
    id: row.sub,
    username: row.username,
    name: row.displayName,
    enabled: row.enabled,
    revision: typeof row.revision === "number" ? row.revision : 0,
  };
}

export async function exchangeHubCode(input: { code: string; redirectUri: string; codeVerifier: string }): Promise<HubIdentity> {
  const config = getHubSsoConfig(input.redirectUri);
  const raw = await hubRequest<unknown>("/api/scout/exchange", {
    method: "POST",
    body: JSON.stringify({
      code: input.code,
      clientId: config.clientId,
      redirectUri: config.redirectUri,
      codeVerifier: input.codeVerifier,
    }),
  });
  const identity = validIdentity(raw);
  if (!identity) throw new HubSsoError(401, "HUB_AUTH_FAILED", "authentication", "HUB 登录校验失败。");
  return identity;
}

export async function fetchHubMembers(): Promise<HubIdentity[]> {
  const raw = await hubRequest<{ items?: unknown[] }>("/api/scout/members");
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) {
    throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务返回无效。");
  }
  const items: HubIdentity[] = [];
  for (const item of raw.items) {
    if (!item || typeof item !== "object") {
      throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务返回无效。");
    }
    const identity = validIdentity({ ...(item as Record<string, unknown>), displayName: (item as Record<string, unknown>).name, sub: (item as Record<string, unknown>).id });
    if (!identity) {
      throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务返回无效。");
    }
    items.push(identity);
  }
  return items;
}

async function hubSchemaReady(tx: FamilySql): Promise<boolean> {
  try {
    const rows = await tx.query("SELECT 1 FROM hub_schema_migrations WHERE version = $1", ["hub-sso-v1"]);
    return rows.length === 1;
  } catch {
    return false;
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

async function disableAccountInTx(tx: FamilySql, accountId: string): Promise<string> {
  const prior = (await tx.query(
    "SELECT value FROM account_settings WHERE account_id = $1 AND key = $2",
    [accountId, VIRTUAL_EMBY_SETTING_KEYS.token],
  ))[0] as { value?: unknown } | undefined;
  const fingerprint = fingerprintEmbyMasterToken(typeof prior?.value === "string" ? prior.value : null) ?? "";
  await tx.query("UPDATE accounts SET is_disabled = $1 WHERE id = $2 AND is_owner = $3", [true, accountId, false]);
  await tx.query("DELETE FROM sessions WHERE account_id = $1", [accountId]);
  await tx.query(
    `INSERT INTO account_settings (account_id, key, value) VALUES ($1, $2, $3)
     ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value`,
    [accountId, VIRTUAL_EMBY_SETTING_KEYS.token, randomBytes(24).toString("hex")],
  );
  return fingerprint;
}

async function ownerAccountId(tx: FamilySql): Promise<string> {
  const row = (await tx.query("SELECT id FROM accounts WHERE is_owner = $1 ORDER BY created_at, id LIMIT 1", [true]))[0] as { id?: unknown } | undefined;
  if (!row || typeof row.id !== "string") throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "巡影站主账号尚未就绪。");
  return row.id;
}

async function ensureHubAccountInTx(tx: FamilySql, ownerId: string, identity: HubIdentity): Promise<string> {
  if (!identity.enabled) throw new HubSsoError(403, "HUB_MEMBER_DISABLED", "authorization", "HUB 账号不可用。");
  const existing = (await tx.query(
    "SELECT account_id FROM account_external_identities WHERE provider = $1 AND external_subject = $2",
    ["hub", identity.id],
  ))[0] as { account_id?: unknown } | undefined;
  const now = new Date().toISOString();
  if (existing && typeof existing.account_id === "string") {
    const accountId = existing.account_id;
    await tx.query("UPDATE accounts SET is_disabled = $1 WHERE id = $2 AND is_owner = $3", [false, accountId, false]);
    return accountId;
  }
  let username = identity.username.trim();
  if (Array.from(username).length < 2 || Array.from(username).length > 128 || /[\u0000-\u001f\u007f]/.test(username)) {
    username = `hub_${identity.id}`;
  }
  const clash = await tx.query("SELECT id FROM accounts WHERE username = $1", [username]);
  if (clash.length > 0) username = `hub_${identity.id}`.slice(0, 128);
  const accountId = `acct_${randomBytes(12).toString("hex")}`;
  await tx.query(
    `INSERT INTO accounts (id, username, password_hash, group_id, is_owner, is_disabled, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [accountId, username, "!hub-sso", null, false, false, now],
  );
  await tx.query(
    `INSERT INTO account_external_identities (provider, external_subject, account_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5)`,
    ["hub", identity.id, accountId, now, now],
  );
  await tx.query(
    "INSERT INTO family_memberships (member_account_id, owner_account_id, created_at) VALUES ($1, $2, $3)",
    [accountId, ownerId, now],
  );
  return accountId;
}

export async function resolveHubLoginAccount(identity: HubIdentity): Promise<{ accountId: string; isOwner: boolean }> {
  return getFamilyStore().transaction(async (tx) => {
    if (!(await hubSchemaReady(tx))) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 账号服务尚未就绪。");
    const ownerId = await ownerAccountId(tx);
    if (identity.id === "hub-admin") return { accountId: ownerId, isOwner: true };
    const accountId = await ensureHubAccountInTx(tx, ownerId, identity);
    return { accountId, isOwner: false };
  });
}

export async function isHubManagedAccount(accountId: string): Promise<boolean> {
  try {
    return await getFamilyStore().read(async (tx) => {
      if (!(await hubSchemaReady(tx))) return false;
      const rows = await tx.query(
        "SELECT 1 FROM account_external_identities WHERE provider = $1 AND account_id = $2",
        ["hub", accountId],
      );
      return rows.length === 1;
    });
  } catch {
    return false;
  }
}

export async function listHubMembers(): Promise<HubMemberList> {
  const members = (await fetchHubMembers()).filter((member) => member.enabled);
  const accounts = new Map<string, string>();
  try {
    await getFamilyStore().read(async (tx) => {
      if (!(await hubSchemaReady(tx))) return;
      const rows = await tx.query(
        "SELECT external_subject, account_id FROM account_external_identities WHERE provider = $1",
        ["hub"],
      );
      for (const row of rows) accounts.set(str((row as Record<string, unknown>).external_subject), str((row as Record<string, unknown>).account_id));
    });
  } catch {
    // Mapping lookup is optional; the HUB directory is still useful before first login.
  }
  const items: HubMemberInfo[] = members.map((member) => ({
    hubUserId: member.id,
    username: member.username,
    displayName: member.name,
    enabled: true,
    accountId: accounts.get(member.id) ?? null,
  }));
  return { items, syncedAt: new Date().toISOString(), source: "hub" };
}

export async function getHubIdentityForGrant(hubUserId: string): Promise<HubIdentity> {
  const members = await fetchHubMembers();
  const found = members.find((member) => member.id === hubUserId);
  if (!found || !found.enabled) throw new HubSsoError(409, "HUB_MEMBER_UNAVAILABLE", "conflict", "该 HUB 成员不存在或已停用。");
  return found;
}

export async function ensureHubAccountForTransaction(tx: FamilySql, ownerId: string, identity: HubIdentity): Promise<string> {
  if (!(await hubSchemaReady(tx))) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 账号服务尚未就绪。");
  const owner = (await tx.query("SELECT id FROM accounts WHERE id = $1 AND is_owner = $2", [ownerId, true]))[0];
  if (!owner) throw new HubSsoError(403, "OWNER_REQUIRED", "authorization", "仅拥有者可执行此操作。");
  return ensureHubAccountInTx(tx, ownerId, identity);
}

let syncing = false;

export async function syncHubSsoOnce(): Promise<void> {
  if (!isHubSsoEnabled() || syncing) return;
  syncing = true;
  try {
    const members = await fetchHubMembers();
    const enabled = new Map(members.map((member) => [member.id, member.enabled]));
    const revoked: Array<{ accountId: string; fingerprint: string }> = [];
    await getFamilyStore().transaction(async (tx) => {
      if (!(await hubSchemaReady(tx))) return;
      const rows = await tx.query(
        `SELECT e.external_subject, e.account_id, a.is_disabled, a.is_owner
         FROM account_external_identities e JOIN accounts a ON a.id = e.account_id
         WHERE e.provider = $1`,
        ["hub"],
      );
      for (const row of rows) {
        const record = row as Record<string, unknown>;
        const subject = str(record.external_subject);
        const accountId = str(record.account_id);
        const disabled = record.is_disabled === true || record.is_disabled === 1 || record.is_disabled === "1";
        const isOwner = record.is_owner === true || record.is_owner === 1 || record.is_owner === "1";
        if (isOwner) continue;
        if (enabled.get(subject) !== true) {
          if (disabled) continue;
          const fingerprint = await disableAccountInTx(tx, accountId);
          revoked.push({ accountId, fingerprint });
        } else if (disabled) {
          await tx.query("UPDATE accounts SET is_disabled = $1 WHERE id = $2 AND is_owner = $3", [false, accountId, false]);
        }
      }
    });
    for (const item of revoked) cancelFamilyViewerStreams(item.accountId, item.fingerprint);
  } catch (error) {
    console.info(JSON.stringify({ event: "hub_sso_sync_failed", code: error instanceof HubSsoError ? error.code : "UNKNOWN" }));
  } finally {
    syncing = false;
  }
}

export async function hubManagedAccountIds(): Promise<Set<string>> {
  try {
    return await getFamilyStore().read(async (tx) => {
      if (!(await hubSchemaReady(tx))) return new Set<string>();
      const rows = await tx.query("SELECT account_id FROM account_external_identities WHERE provider = $1", ["hub"]);
      return new Set(rows.map((row) => str((row as Record<string, unknown>).account_id)));
    });
  } catch {
    return new Set<string>();
  }
}

function sameSecret(left: string, right: string): boolean {
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** HUB → Scout server-to-server client authentication (CN-03). */
export function hubClientAuthorized(request: Request): boolean {
  const clientId = process.env.HUB_SSO_CLIENT_ID?.trim();
  const clientSecret = process.env.HUB_SSO_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("basic ")) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
  } catch {
    return false;
  }
  const index = decoded.indexOf(":");
  if (index <= 0) return false;
  return decoded.slice(0, index) === clientId && sameSecret(decoded.slice(index + 1), clientSecret);
}

function hubEmbyServerUrl(): string {
  const raw = (process.env.MEDIA_TRACK_ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  for (const entry of raw) {
    try {
      const url = new URL(entry.includes("://") ? entry : `https://${entry}`);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) {
        return `${url.origin}/emby`;
      }
    } catch { /* try next origin */ }
  }
  throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "播放器服务地址尚未配置。");
}

export interface HubEmbyAccess {
  serverUrl: string;
  username: string;
  token: string;
  hasActiveGrant: boolean;
}

export interface HubOwnerEmbyAccess {
  serverUrl: string;
  username: string;
  token: string;
}

/** CN-05: resolve the Scout owner's player connection info. Never logs the token. */
export async function getHubOwnerEmbyAccess(): Promise<HubOwnerEmbyAccess> {
  if (!isHubSsoEnabled()) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务尚未启用。");
  const owner = await getFamilyStore().read(async (tx) => {
    if (!(await hubSchemaReady(tx))) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "巡影站主账号尚未就绪。");
    const ownerId = await ownerAccountId(tx);
    const row = (await tx.query("SELECT username, is_disabled FROM accounts WHERE id = $1 AND is_owner = $2", [ownerId, true]))[0] as { username?: unknown; is_disabled?: unknown } | undefined;
    if (!row || typeof row.username !== "string") throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "巡影站主账号尚未就绪。");
    if (row.is_disabled === true || row.is_disabled === 1 || row.is_disabled === "1") {
      throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "巡影站主账号不可用。");
    }
    return { id: ownerId, username: row.username };
  });
  const repo = getWorkflowRepository();
  const token = await ensureVirtualEmbyToken(repo, owner.id);
  return { serverUrl: hubEmbyServerUrl(), username: owner.username, token };
}

/** CN-03: resolve one HUB member's player connection info. Never logs the token. */
export async function getHubEmbyAccess(hubUserId: string): Promise<HubEmbyAccess> {
  if (!isHubSsoEnabled()) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务尚未启用。");
  if (hubUserId === "hub-admin") throw new HubSsoError(403, "HUB_MEMBER_UNAVAILABLE", "authorization", "HUB 账号不可用。");
  const members = await fetchHubMembers();
  const identity = members.find((member) => member.id === hubUserId);
  if (!identity || !identity.enabled) {
    throw new HubSsoError(403, "HUB_MEMBER_UNAVAILABLE", "authorization", "HUB 账号不可用。");
  }
  const resolved = await resolveHubLoginAccount(identity);
  const repo = getWorkflowRepository();
  const account = await repo.getAccountById(resolved.accountId);
  if (!account) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "巡影账号尚未就绪。");
  const token = await ensureVirtualEmbyToken(repo, resolved.accountId);
  const hasActiveGrant = await getFamilyStore().read(async (tx) => {
    if (!(await hubSchemaReady(tx))) return false;
    const rows = await tx.query(
      "SELECT 1 FROM family_share_grants WHERE member_account_id = $1 AND grant_state = $2 LIMIT 1",
      [resolved.accountId, "active"],
    );
    return rows.length > 0;
  });
  return { serverUrl: hubEmbyServerUrl(), username: account.username, token, hasActiveGrant };
}

export interface HubFamilyStorageView {
  id: string;
  provider: string;
  label: string;
  status: string;
  createdAt: string;
}

export interface HubFamilyGrantView {
  grantId: string;
  storageId: string;
  memberId: string;
  hubUserId: string | null;
  memberUsername: string;
  grantState: "active" | "revoked";
  grantVersion: string;
  createdAt: string;
  updatedAt: string;
}

export interface HubFamilyGrantsSnapshot {
  storages: HubFamilyStorageView[];
  grants: HubFamilyGrantView[];
}

export async function resolveHubOwnerAccountId(): Promise<string> {
  if (!isHubSsoEnabled()) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "HUB 登录服务尚未启用。");
  return getFamilyStore().read(async (tx) => {
    if (!(await hubSchemaReady(tx))) throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "巡影站主账号尚未就绪。");
    const ownerId = await ownerAccountId(tx);
    const row = (await tx.query("SELECT id, is_disabled FROM accounts WHERE id = $1 AND is_owner = $2", [ownerId, true]))[0] as { id?: unknown; is_disabled?: unknown } | undefined;
    if (!row || typeof row.id !== "string") throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "巡影站主账号尚未就绪。");
    if (row.is_disabled === true || row.is_disabled === 1 || row.is_disabled === "1") {
      throw new HubSsoError(503, "HUB_UNAVAILABLE", "unavailable", "巡影站主账号不可用。");
    }
    return ownerId;
  });
}

/** Return the Scout owner's connected storages and all family share grants mapped to HUB user IDs. */
export async function getHubFamilyGrantsSnapshot(): Promise<HubFamilyGrantsSnapshot> {
  const ownerId = await resolveHubOwnerAccountId();
  return getFamilyStore().read(async (tx) => {
    const storageRows = await tx.query(
      `SELECT id, provider, label, status, created_at
       FROM connected_storages
       WHERE account_id = $1
       ORDER BY created_at ASC, id ASC`,
      [ownerId],
    );
    const storages: HubFamilyStorageView[] = storageRows.map((row) => ({
      id: String(row.id ?? ""),
      provider: String(row.provider ?? ""),
      label: typeof row.label === "string" && row.label.trim() ? row.label.trim() : String(row.provider ?? row.id ?? ""),
      status: typeof row.status === "string" && row.status.trim() ? row.status.trim() : "active",
      createdAt: String(row.created_at ?? ""),
    }));
    const grantRows = await tx.query(
      `SELECT g.id AS grant_id,
              g.storage_id,
              g.member_account_id AS member_id,
              ei.external_subject AS hub_user_id,
              a.username AS member_username,
              g.grant_state,
              CAST(g.grant_version AS TEXT) AS grant_version,
              g.created_at,
              g.updated_at
       FROM family_share_grants g
       JOIN accounts a ON a.id = g.member_account_id
       LEFT JOIN account_external_identities ei
         ON ei.account_id = g.member_account_id AND ei.provider = $2
       WHERE g.owner_account_id = $1
       ORDER BY g.created_at ASC, g.id ASC`,
      [ownerId, "hub"],
    );
    const grants: HubFamilyGrantView[] = grantRows.map((row) => ({
      grantId: String(row.grant_id ?? ""),
      storageId: String(row.storage_id ?? ""),
      memberId: String(row.member_id ?? ""),
      hubUserId: typeof row.hub_user_id === "string" && row.hub_user_id.trim() ? row.hub_user_id : null,
      memberUsername: String(row.member_username ?? ""),
      grantState: row.grant_state === "revoked" ? "revoked" : "active",
      grantVersion: String(row.grant_version ?? "1"),
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
    }));
    return { storages, grants };
  });
}
