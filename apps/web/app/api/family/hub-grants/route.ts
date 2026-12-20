import { randomUUID } from "node:crypto";
import { NextResponse, connection, type NextRequest } from "next/server";
import {
  HubSsoError,
  getHubFamilyGrantsSnapshot,
  getHubIdentityForGrant,
  hubClientAuthorized,
  isHubSsoEnabled,
  resolveHubOwnerAccountId,
} from "../../../../lib/hub-sso";
import {
  FamilyServiceError,
  grantFamilyStorage,
  revokeFamilyGrant,
} from "../../../../lib/family-share-service";

const NO_STORE = {
  "Cache-Control": "private, no-store",
  "Pragma": "no-cache",
  "Vary": "Authorization",
  "X-Content-Type-Options": "nosniff",
};

function failure(status: number, code: string, message: string): NextResponse {
  return NextResponse.json({ error: { code, message } }, { status, headers: NO_STORE });
}

function authorize(request: NextRequest): NextResponse | null {
  const clientId = process.env.HUB_SSO_CLIENT_ID?.trim();
  const clientSecret = process.env.HUB_SSO_CLIENT_SECRET?.trim();
  if (!isHubSsoEnabled() || !clientId || !clientSecret) {
    return failure(503, "HUB_UNAVAILABLE", "HUB 登录服务尚未配置。");
  }
  if (!hubClientAuthorized(request)) {
    return failure(401, "INVALID_CLIENT", "客户端认证失败。");
  }
  return null;
}

export async function GET(request: NextRequest) {
  await connection();
  const denied = authorize(request);
  if (denied) return denied;
  try {
    const snapshot = await getHubFamilyGrantsSnapshot();
    return NextResponse.json(snapshot, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof HubSsoError) return failure(error.status, error.code, error.message);
    if (error instanceof FamilyServiceError) return failure(error.status, error.code, error.message);
    return failure(503, "HUB_UNAVAILABLE", "巡影网盘授权数据暂时不可用。");
  }
}

export async function POST(request: NextRequest) {
  await connection();
  const denied = authorize(request);
  if (denied) return denied;
  if ((request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return failure(400, "VALIDATION_FAILED", "请求必须为 JSON。");
  }
  let body: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > 8192) throw new Error("too large");
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
    body = parsed as Record<string, unknown>;
  } catch {
    return failure(400, "VALIDATION_FAILED", "请求内容无效。");
  }

  const action = body.action;
  const key =
    typeof body.idempotencyKey === "string" && body.idempotencyKey.trim().length >= 8
      ? body.idempotencyKey.trim().slice(0, 128)
      : `hub-${randomUUID()}`;
  const requestId = `req_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

  try {
    const ownerId = await resolveHubOwnerAccountId();
    if (action === "grant") {
      const storageId = typeof body.storageId === "string" ? body.storageId.trim() : "";
      const hubUserId = typeof body.hubUserId === "string" ? body.hubUserId.trim() : "";
      const expectedGrantVersion =
        body.expectedGrantVersion === null || body.expectedGrantVersion === undefined
          ? null
          : String(body.expectedGrantVersion);
      if (!storageId || !hubUserId) {
        return failure(400, "VALIDATION_FAILED", "缺少网盘或成员标识。");
      }
      const identity = await getHubIdentityForGrant(hubUserId);
      const hubMember = {
        id: identity.id,
        username: identity.username,
        name: identity.name,
        enabled: identity.enabled,
      };
      const result = await grantFamilyStorage(
        ownerId,
        key,
        requestId,
        { storageId, hubUserId, expectedGrantVersion },
        hubMember,
      );
      const snapshot = await getHubFamilyGrantsSnapshot();
      return NextResponse.json({ ok: true, result, ...snapshot }, { headers: NO_STORE });
    }

    if (action === "revoke") {
      const grantId = typeof body.grantId === "string" ? body.grantId.trim() : "";
      const expectedGrantVersion =
        typeof body.expectedGrantVersion === "string" || typeof body.expectedGrantVersion === "number"
          ? String(body.expectedGrantVersion)
          : "";
      if (!grantId || !expectedGrantVersion) {
        return failure(400, "VALIDATION_FAILED", "缺少授权记录或版本号。");
      }
      const { result } = await revokeFamilyGrant(ownerId, key, requestId, grantId, {
        expectedGrantVersion,
      });
      const snapshot = await getHubFamilyGrantsSnapshot();
      return NextResponse.json({ ok: true, result, ...snapshot }, { headers: NO_STORE });
    }

    return failure(400, "VALIDATION_FAILED", "不支持的操作类型。");
  } catch (error) {
    if (error instanceof HubSsoError) return failure(error.status, error.code, error.message);
    if (error instanceof FamilyServiceError) return failure(error.status, error.code, error.message);
    return failure(503, "HUB_UNAVAILABLE", "巡影网盘授权操作失败，请稍后重试。");
  }
}
