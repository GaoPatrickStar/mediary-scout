/**
 * Typed client for the 11 frozen /api/family/* routes.
 *
 * Contract invariants enforced on every call:
 * - cache: "no-store" and credentials: "same-origin" on every read & write
 * - Idempotency-Key passed ONLY via HTTP header (never duplicated in JSON body)
 * - Strict JSON payloads matching OpenAPI additionalProperties: false
 * - Never guesses committed or not_committed on network/timeout/5xx loss
 */

import type {
  CreateMemberPayload,
  FamilyApiErrorBody,
  FamilyApiErrorEnvelope,
  FamilyGrant,
  FamilyGrantList,
  FamilyMediaPage,
  FamilyMember,
  FamilyMemberList,
  FamilyMutationResult,
  FamilyOperationResult,
  FamilyOverview,
  FamilyGrantTargetPayload,
  HubMemberList,
  RevokeRequestPayload,
  SetMemberStatusPayload,
  ShareOperationType,
  OperationOutcome,
} from "./family-share-types";
import { isValidIdempotencyKey } from "./family-share-types";

const DEFAULT_TIMEOUT_MS = 12_000;
export const VERIFY_BACKOFF_MS = [2_000, 4_000, 6_000] as const;

export type ApiCallResult<T> =
  | {
      ok: true;
      status: number;
      data: T;
    }
  | {
      ok: false;
      /** HTTP status, or 0 for network/timeout abort where no HTTP response arrived. */
      status: number;
      networkError: boolean;
      timedOut: boolean;
      error: FamilyApiErrorBody | null;
      message: string;
      requestId: string | null;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseErrorEnvelope(raw: unknown): FamilyApiErrorBody | null {
  if (!isRecord(raw) || !isRecord(raw.error)) {
    return null;
  }
  const err = raw.error;
  if (
    typeof err.code !== "string" ||
    typeof err.category !== "string" ||
    typeof err.message !== "string" ||
    typeof err.requestId !== "string"
  ) {
    return null;
  }
  return (raw as unknown as FamilyApiErrorEnvelope).error;
}

async function fetchJsonNoStore<T>(
  url: string,
  init: {
    method: "GET" | "POST" | "PATCH";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    signal?: AbortSignal | undefined;
  },
): Promise<ApiCallResult<T>> {
  const controller = new AbortController();
  let timedOut = false;
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (init.signal) {
    if (init.signal.aborted) {
      clearTimeout(timer);
      return {
        ok: false,
        status: 0,
        networkError: true,
        timedOut: false,
        error: null,
        message: "请求已取消",
        requestId: null,
      };
    }
    init.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const response = await fetch(url, {
      method: init.method,
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(init.headers ?? {}),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: controller.signal,
    });

    const contentType = response.headers.get("content-type") ?? "";
    let parsed: unknown = null;
    if (contentType.includes("application/json")) {
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
    }

    if (response.ok) {
      if (parsed === null) {
        return {
          ok: false,
          status: response.status,
          networkError: false,
          timedOut: false,
          error: null,
          message: "服务端返回了无效的响应格式。",
          requestId: null,
        };
      }
      return {
        ok: true,
        status: response.status,
        data: parsed as T,
      };
    }

    const parsedError = parseErrorEnvelope(parsed);
    return {
      ok: false,
      status: response.status,
      networkError: false,
      timedOut: false,
      error: parsedError,
      message: parsedError?.message ?? `请求失败（HTTP ${response.status}）。`,
      requestId: parsedError?.requestId ?? null,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      networkError: true,
      timedOut,
      error: null,
      message: timedOut ? "请求超时，未收到服务端响应。" : "网络连接异常，未收到服务端响应。",
      requestId: null,
    };
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onExternalAbort);
  }
}

function assertValidKey(idempotencyKey: string): void {
  if (!isValidIdempotencyKey(idempotencyKey)) {
    throw new Error("Invalid Idempotency-Key format");
  }
}

export function listFamilyMembers(signal?: AbortSignal): Promise<ApiCallResult<FamilyMemberList>> {
  return fetchJsonNoStore<FamilyMemberList>("/api/family/members", {
    method: "GET",
    signal,
  });
}

/**
 * CN-02: HUB member directory for the owner-facing member picker. Read-only;
 * no passwords, emails or HUB sessions ever appear in this payload.
 */
export function listHubMembers(signal?: AbortSignal): Promise<ApiCallResult<HubMemberList>> {
  return fetchJsonNoStore<HubMemberList>("/api/family/hub-members", {
    method: "GET",
    signal,
  });
}

export function createFamilyMember(
  payload: CreateMemberPayload,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<ApiCallResult<FamilyMember>> {
  assertValidKey(idempotencyKey);
  const strictBody: CreateMemberPayload = {
    username: payload.username,
    password: payload.password,
  };
  return fetchJsonNoStore<FamilyMember>("/api/family/members", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(strictBody),
    signal,
  });
}

export function setFamilyMemberStatus(
  memberId: string,
  payload: SetMemberStatusPayload,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<ApiCallResult<FamilyMember>> {
  assertValidKey(idempotencyKey);
  const strictBody: SetMemberStatusPayload = {
    isDisabled: payload.isDisabled,
  };
  return fetchJsonNoStore<FamilyMember>(`/api/family/members/${encodeURIComponent(memberId)}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(strictBody),
    signal,
  });
}

export function listFamilyGrants(signal?: AbortSignal): Promise<ApiCallResult<FamilyGrantList>> {
  return fetchJsonNoStore<FamilyGrantList>("/api/family/grants", {
    method: "GET",
    signal,
  });
}

export function getFamilyGrant(
  grantId: string,
  signal?: AbortSignal,
): Promise<ApiCallResult<FamilyGrant>> {
  return fetchJsonNoStore<FamilyGrant>(`/api/family/grants/${encodeURIComponent(grantId)}`, {
    method: "GET",
    signal,
  });
}

export function grantFamilyStorage(
  payload: FamilyGrantTargetPayload,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<ApiCallResult<FamilyMutationResult>> {
  assertValidKey(idempotencyKey);
  // Exactly one of hubUserId / memberId — never send both, never send extra keys.
  const strictBody: FamilyGrantTargetPayload =
    "hubUserId" in payload
      ? {
          storageId: payload.storageId,
          hubUserId: payload.hubUserId,
          expectedGrantVersion: payload.expectedGrantVersion,
        }
      : {
          storageId: payload.storageId,
          memberId: payload.memberId,
          expectedGrantVersion: payload.expectedGrantVersion,
        };
  return fetchJsonNoStore<FamilyMutationResult>("/api/family/grants", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(strictBody),
    signal,
  });
}

export function revokeFamilyGrant(
  grantId: string,
  payload: RevokeRequestPayload,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<ApiCallResult<FamilyMutationResult>> {
  assertValidKey(idempotencyKey);
  const strictBody: RevokeRequestPayload = {
    expectedGrantVersion: payload.expectedGrantVersion,
  };
  return fetchJsonNoStore<FamilyMutationResult>(
    `/api/family/grants/${encodeURIComponent(grantId)}/revoke`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(strictBody),
      signal,
    },
  );
}

export function getFamilyOverview(signal?: AbortSignal): Promise<ApiCallResult<FamilyOverview>> {
  return fetchJsonNoStore<FamilyOverview>("/api/family/overview", {
    method: "GET",
    signal,
  });
}

export function getFamilyGrantMedia(
  grantId: string,
  options?: { page?: number; pageSize?: number; signal?: AbortSignal },
): Promise<ApiCallResult<FamilyMediaPage>> {
  const page = Math.max(1, Math.trunc(options?.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.trunc(options?.pageSize ?? 20)));
  const qs = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
  });
  return fetchJsonNoStore<FamilyMediaPage>(
    `/api/family/grants/${encodeURIComponent(grantId)}/media?${qs.toString()}`,
    {
      method: "GET",
      signal: options?.signal,
    },
  );
}

export function getFamilyOperationByKey(
  operationType: ShareOperationType,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<ApiCallResult<FamilyOperationResult>> {
  assertValidKey(idempotencyKey);
  const qs = new URLSearchParams({ operationType });
  return fetchJsonNoStore<FamilyOperationResult>(
    `/api/family/operations/by-key?${qs.toString()}`,
    {
      method: "GET",
      headers: {
        "Idempotency-Key": idempotencyKey,
      },
      signal,
    },
  );
}

export function getFamilyOperationById(
  operationId: string,
  signal?: AbortSignal,
): Promise<ApiCallResult<FamilyOperationResult>> {
  return fetchJsonNoStore<FamilyOperationResult>(
    `/api/family/operations/${encodeURIComponent(operationId)}`,
    {
      method: "GET",
      signal,
    },
  );
}

/**
 * Classify a revoke API response strictly according to Contract §7 & §10:
 * - HTTP 200 with outcome="committed" -> "committed"
 * - Explicit 4xx business/validation/conflict or 503 OPERATION_NOT_COMMITTED or
 *   error.operation.outcome === "not_committed" -> "not_committed"
 * - Network loss, timeout, 503 OPERATION_OUTCOME_UNKNOWN, unexpected 5xx,
 *   or operation outcome "unknown" -> "unknown" (never guess!)
 *
 * Annex v1.0 §6 freezes the outcome vocabulary to committed / not_committed / unknown:
 * there is no separate "pending" UI state. If a legacy payload still carries the string
 * "pending", it is folded into "unknown" at runtime (never exposed as its own state).
 */
function normalizeOutcome(raw: string | null | undefined): OperationOutcome | null {
  if (raw === "committed" || raw === "not_committed" || raw === "unknown") return raw;
  if (raw === "pending") return "unknown";
  return null;
}

export function classifyRevokeResponse(
  result: ApiCallResult<FamilyMutationResult>,
): {
  outcome: "committed" | "not_committed" | "unknown";
  operationId: string | null;
  committedGrantVersion: string | null;
  errorCode: string | null;
  requestId: string | null;
  hasPersistentNotCommittedRecord: boolean;
} {
  if (result.ok && result.data.outcome === "committed") {
    return {
      outcome: "committed",
      operationId: result.data.operationId,
      committedGrantVersion: result.data.committedGrantVersion,
      errorCode: null,
      requestId: result.data.requestId,
      hasPersistentNotCommittedRecord: false,
    };
  }

  if (result.ok) {
    return {
      outcome: "unknown",
      operationId: result.data.operationId ?? null,
      committedGrantVersion: null,
      errorCode: null,
      requestId: result.data.requestId ?? null,
      hasPersistentNotCommittedRecord: false,
    };
  }

  const op = result.error?.operation ?? null;
  const code = result.error?.code ?? null;
  const opOutcome = normalizeOutcome(op?.outcome ?? null);

  if (op && opOutcome === "committed") {
    return {
      outcome: "committed",
      operationId: op.operationId,
      committedGrantVersion: op.committedGrantVersion,
      errorCode: op.errorCode,
      requestId: result.requestId,
      hasPersistentNotCommittedRecord: false,
    };
  }

  if (op && opOutcome === "not_committed") {
    return {
      outcome: "not_committed",
      operationId: op.operationId,
      committedGrantVersion: null,
      errorCode: op.errorCode ?? code,
      requestId: result.requestId,
      hasPersistentNotCommittedRecord: op.operationId !== null,
    };
  }

  if (op && opOutcome === "unknown") {
    return {
      outcome: "unknown",
      operationId: op.operationId,
      committedGrantVersion: null,
      errorCode: op.errorCode ?? code,
      requestId: result.requestId,
      hasPersistentNotCommittedRecord: false,
    };
  }

  if (code === "OPERATION_NOT_COMMITTED") {
    return {
      outcome: "not_committed",
      operationId: null,
      committedGrantVersion: null,
      errorCode: code,
      requestId: result.requestId,
      hasPersistentNotCommittedRecord: false,
    };
  }

  if (code === "OPERATION_OUTCOME_UNKNOWN" || result.networkError || result.timedOut) {
    return {
      outcome: "unknown",
      operationId: null,
      committedGrantVersion: null,
      errorCode: code,
      requestId: result.requestId,
      hasPersistentNotCommittedRecord: false,
    };
  }

  // Explicit 4xx responses are known non-committed rejections (validation, auth, 404, 409).
  if (result.status >= 400 && result.status < 500) {
    return {
      outcome: "not_committed",
      operationId: null,
      committedGrantVersion: null,
      errorCode: code,
      requestId: result.requestId,
      hasPersistentNotCommittedRecord: false,
    };
  }

  // All other 5xx / unknown statuses must remain unknown.
  return {
    outcome: "unknown",
    operationId: null,
    committedGrantVersion: null,
    errorCode: code,
    requestId: result.requestId,
    hasPersistentNotCommittedRecord: false,
  };
}
