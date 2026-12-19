/**
 * Frozen API Contract v1.0 types and monotonic BigInt version helpers
 * aligned with docs/family-accounts-openapi-v1.0.json & docs/family-accounts-contract-v1.0.md.
 */

export const MAX_GRANT_VERSION_BIGINT = 9223372036854775807n;
const GRANT_VERSION_REGEX = /^[1-9][0-9]{0,18}$/;
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_-]{16,128}$/;

export type GrantState = "active" | "revoked";
export type SharingState = "none" | "active" | "revoked";
export type MediaState = "ready" | "empty" | null;
/**
 * Frozen contract outcome vocabulary (Annex v1.0 §6): only committed / not_committed / unknown.
 * "unknown" means "result unconfirmed"; there is NO separate "pending" state exposed to the UI.
 */
export type OperationOutcome = "committed" | "not_committed" | "unknown";
export type OperationType = "share_grant" | "share_revoke" | "member_create" | "member_status";
export type ShareOperationType = "share_grant" | "share_revoke";
export type FamilyMediaType = "movie" | "tv" | "variety" | "anime";

export type ApiErrorCategory =
  | "validation"
  | "authentication"
  | "authorization"
  | "conflict"
  | "unavailable"
  | "internal";

export interface FamilyMember {
  memberId: string;
  username: string;
  isDisabled: boolean;
  createdAt: string;
}

export interface FamilyMemberList {
  items: FamilyMember[];
}

export interface CreateMemberPayload {
  username: string;
  password: string;
}

export interface SetMemberStatusPayload {
  isDisabled: boolean;
}

export interface FamilyGrant {
  grantId: string;
  ownerId: string;
  storageId: string;
  memberId: string;
  /** Present when the grant was created for a HUB-managed member (CN-02). */
  hubUserId?: string | null;
  grantState: GrantState;
  grantVersion: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * CN-02: read-only member directory sourced from HUB (`GET /api/family/hub-members`).
 * Only HUB-enabled members are returned; accountId is null until the member signs in
 * (or is granted) once and a local mapping/account is JIT-created.
 */
export interface HubMemberInfo {
  hubUserId: string;
  username: string;
  displayName: string;
  enabled: boolean;
  accountId: string | null;
}

export interface HubMemberList {
  items: HubMemberInfo[];
  syncedAt: string;
  source: "hub";
}

export interface FamilyGrantList {
  items: FamilyGrant[];
}

export interface GrantRequestPayload {
  storageId: string;
  memberId: string;
  expectedGrantVersion: string | null;
}

/**
 * CN-02: frontend grant-create body — exactly one of hubUserId (HUB member, server
 * JIT-creates the mapping/account) or memberId (legacy transitional local account).
 * Kept separate from `GrantRequestPayload` so the v1.0 backend service type is untouched.
 */
export type FamilyGrantTargetPayload =
  | { storageId: string; hubUserId: string; expectedGrantVersion: string | null }
  | { storageId: string; memberId: string; expectedGrantVersion: string | null };

export interface RevokeRequestPayload {
  expectedGrantVersion: string;
}

export interface FamilyOperationResult {
  requestId: string;
  operationId: string | null;
  operationType: OperationType;
  grantId: string | null;
  targetGrantVersion: string | null;
  committedGrantVersion: string | null;
  grantVersion: string | null;
  outcome: OperationOutcome;
  changed: boolean | null;
  errorCode: string | null;
  completedAt: string | null;
}

export interface FamilyMutationResult {
  requestId: string;
  operationId: string;
  operationType: OperationType;
  grantId: string;
  targetGrantVersion: string | null;
  committedGrantVersion: string;
  grantVersion: string;
  outcome: "committed";
  changed: boolean;
  errorCode: null;
  completedAt: string;
}

export interface FamilyGrantStateView extends FamilyGrant {
  mediaState: MediaState;
  totalMedia: number | null;
}

export interface FamilyOverview {
  sharingState: SharingState;
  grants: FamilyGrantStateView[];
}

export interface FamilyMediaItem {
  itemId: string;
  name: string;
  mediaType: FamilyMediaType;
}

export interface FamilyMediaPage {
  grantId: string;
  grantVersion: string;
  items: FamilyMediaItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface FamilyApiErrorBody {
  code: string;
  category: ApiErrorCategory;
  message: string;
  requestId: string;
  operation: FamilyOperationResult | null;
}

export interface FamilyApiErrorEnvelope {
  error: FamilyApiErrorBody;
}

/**
 * Sanitized owner drive descriptor passed from Server Components into the owner
 * family-sharing panel. Contains no credentials, cookies, tokens, or raw providerUid.
 */
export interface OwnerDriveOption {
  id: string;
  label: string;
  provider: string;
  providerLabel: string;
  maskedUid: string;
  status: "active" | "frozen";
}

/**
 * Parse a decimal BIGINT grantVersion string into a bigint.
 * Returns null if the input violates /^[1-9][0-9]{0,18}$/ or exceeds 9223372036854775807.
 * Never converts through JS Number to avoid IEEE-754 precision loss.
 */
export function parseGrantVersion(value: string): bigint | null {
  if (typeof value !== "string" || !GRANT_VERSION_REGEX.test(value)) {
    return null;
  }
  try {
    const parsed = BigInt(value);
    if (parsed < 1n || parsed > MAX_GRANT_VERSION_BIGINT) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isValidGrantVersion(value: string): boolean {
  return parseGrantVersion(value) !== null;
}

/**
 * Strict numerical comparison of two BIGINT decimal grantVersion strings using BigInt().
 * Never uses lexicographical string comparison (prevents "9" > "10" regressions).
 */
export function compareGrantVersion(a: string, b: string): -1 | 0 | 1 {
  const left = parseGrantVersion(a);
  const right = parseGrantVersion(b);
  if (left === null || right === null) {
    throw new RangeError(`Invalid grantVersion for BigInt comparison: "${a}" vs "${b}"`);
  }
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Monotonic merge of a single grant record into an existing map keyed by grantId.
 * Rejects any incoming snapshot whose BigInt(grantVersion) is strictly lower than
 * the highest version already known for that grantId.
 */
export function mergeGrantMonotonic<T extends FamilyGrant>(
  currentById: ReadonlyMap<string, T>,
  highestVersionById: ReadonlyMap<string, bigint>,
  incoming: T,
): {
  grantsById: Map<string, T>;
  highestVersionById: Map<string, bigint>;
  accepted: boolean;
} {
  const incomingVersion = parseGrantVersion(incoming.grantVersion);
  const nextGrants = new Map(currentById);
  const nextVersions = new Map(highestVersionById);

  if (incomingVersion === null) {
    return { grantsById: nextGrants, highestVersionById: nextVersions, accepted: false };
  }

  const knownHighest = nextVersions.get(incoming.grantId);
  if (knownHighest !== undefined && incomingVersion < knownHighest) {
    return { grantsById: nextGrants, highestVersionById: nextVersions, accepted: false };
  }

  nextGrants.set(incoming.grantId, incoming);
  nextVersions.set(incoming.grantId, incomingVersion);
  return { grantsById: nextGrants, highestVersionById: nextVersions, accepted: true };
}

/**
 * Monotonic merge of an authoritative grant list snapshot.
 * Keeps higher-version known states intact if an older snapshot arrives out of order.
 */
export function mergeGrantListMonotonic<T extends FamilyGrant>(
  currentById: ReadonlyMap<string, T>,
  highestVersionById: ReadonlyMap<string, bigint>,
  incomingList: readonly T[],
): {
  grantsById: Map<string, T>;
  highestVersionById: Map<string, bigint>;
  ordered: T[];
} {
  const nextGrants = new Map<string, T>();
  const nextVersions = new Map(highestVersionById);
  const seenIds = new Set<string>();

  for (const item of incomingList) {
    const incomingVersion = parseGrantVersion(item.grantVersion);
    if (incomingVersion === null) continue;
    seenIds.add(item.grantId);
    const knownHighest = nextVersions.get(item.grantId);
    const existing = currentById.get(item.grantId);

    if (knownHighest !== undefined && incomingVersion < knownHighest && existing) {
      nextGrants.set(item.grantId, existing);
    } else {
      nextGrants.set(item.grantId, item);
      if (knownHighest === undefined || incomingVersion > knownHighest) {
        nextVersions.set(item.grantId, incomingVersion);
      }
    }
  }

  // Retain any locally known higher-version grant not present in a stale snapshot.
  for (const [grantId, existing] of currentById.entries()) {
    if (!seenIds.has(grantId)) {
      nextGrants.set(grantId, existing);
    }
  }

  const ordered = [...nextGrants.values()].sort((a, b) => a.grantId.localeCompare(b.grantId));
  return { grantsById: nextGrants, highestVersionById: nextVersions, ordered };
}

/**
 * Recompute authoritative sharingState after monotonic merge of GrantStateView entries.
 * Preserves server-declared sharingState when no higher-version local override contradicts it.
 */
export function deriveMergedOverview(
  currentById: ReadonlyMap<string, FamilyGrantStateView>,
  highestVersionById: ReadonlyMap<string, bigint>,
  incoming: FamilyOverview,
): {
  overview: FamilyOverview;
  grantsById: Map<string, FamilyGrantStateView>;
  highestVersionById: Map<string, bigint>;
} {
  const merged = mergeGrantListMonotonic(currentById, highestVersionById, incoming.grants);
  let sharingState: SharingState = incoming.sharingState;
  if (merged.ordered.length > 0) {
    sharingState = merged.ordered.some((g) => g.grantState === "active") ? "active" : "revoked";
  }
  return {
    overview: {
      sharingState,
      grants: merged.ordered,
    },
    grantsById: merged.grantsById,
    highestVersionById: merged.highestVersionById,
  };
}

/**
 * Generate a contract-compliant Idempotency-Key (16-128 chars, /^[A-Za-z0-9_-]+$/).
 * One key represents a single user intent; unknown outcomes must reuse the exact original key.
 */
export function generateIdempotencyKey(prefix = "fam"): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12) || "fam";
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    const key = `${safePrefix}_${crypto.randomUUID()}`;
    if (IDEMPOTENCY_KEY_REGEX.test(key)) {
      return key;
    }
  }
  const bytes = new Uint8Array(18);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${safePrefix}_${hex}`;
}

export function isValidIdempotencyKey(key: string): boolean {
  return IDEMPOTENCY_KEY_REGEX.test(key);
}
