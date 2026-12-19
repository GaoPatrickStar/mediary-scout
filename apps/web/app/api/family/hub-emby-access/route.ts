import { NextResponse, connection, type NextRequest } from "next/server";
import { HubSsoError, getHubEmbyAccess, hubClientAuthorized, isHubSsoEnabled } from "../../../../lib/hub-sso";

const NO_STORE = {
  "Cache-Control": "private, no-store",
  "Pragma": "no-cache",
  "Vary": "Authorization",
  "X-Content-Type-Options": "nosniff",
};

interface Bucket { tokens: number; updated: number; }
const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 2048;

function allow(key: string): { ok: boolean; retryAfter: number } {
  const now = Date.now();
  if (buckets.size > MAX_BUCKETS) {
    for (const [k, b] of buckets) if (now - b.updated > 10 * 60 * 1000) buckets.delete(k);
    if (buckets.size > MAX_BUCKETS) buckets.clear();
  }
  const bucket = buckets.get(key) ?? { tokens: 10, updated: now };
  const elapsed = Math.max(0, (now - bucket.updated) / 1000);
  bucket.tokens = Math.min(10, bucket.tokens + elapsed);
  bucket.updated = now;
  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    return { ok: true, retryAfter: 0 };
  }
  buckets.set(key, bucket);
  return { ok: false, retryAfter: Math.max(1, Math.ceil(1 - bucket.tokens)) };
}

function failure(status: number, code: string, message: string, retryAfter?: number): NextResponse {
  const headers: Record<string, string> = { ...NO_STORE };
  if (retryAfter !== undefined) headers["Retry-After"] = String(retryAfter);
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

export async function POST(request: NextRequest) {
  await connection();
  const clientId = process.env.HUB_SSO_CLIENT_ID?.trim();
  const clientSecret = process.env.HUB_SSO_CLIENT_SECRET?.trim();
  if (!isHubSsoEnabled() || !clientId || !clientSecret) {
    return failure(503, "HUB_UNAVAILABLE", "HUB 登录服务尚未配置。");
  }
  if (!hubClientAuthorized(request)) {
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
      || request.headers.get("x-real-ip")?.trim() || "unknown";
    const limited = allow(`auth:${ip}`);
    if (!limited.ok) return failure(429, "RATE_LIMITED", "操作过于频繁，请稍后重试。", limited.retryAfter);
    return failure(401, "INVALID_CLIENT", "客户端认证失败。");
  }
  if ((request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return failure(400, "VALIDATION_FAILED", "请求必须为 JSON。");
  }
  let body: unknown;
  try {
    const text = await request.text();
    if (text.length > 4096) throw new Error("too large");
    body = JSON.parse(text);
  } catch {
    return failure(400, "VALIDATION_FAILED", "请求内容无效。");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return failure(400, "VALIDATION_FAILED", "请求内容无效。");
  }
  const keys = Object.keys(body as Record<string, unknown>);
  const hubUserId = (body as Record<string, unknown>).hubUserId;
  if (keys.length !== 1 || keys[0] !== "hubUserId" || typeof hubUserId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(hubUserId)) {
    return failure(400, "VALIDATION_FAILED", "请求内容无效。");
  }
  const limited = allow(`hub:${hubUserId}`);
  if (!limited.ok) return failure(429, "RATE_LIMITED", "操作过于频繁，请稍后重试。", limited.retryAfter);
  try {
    const access = await getHubEmbyAccess(hubUserId);
    return NextResponse.json(access, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof HubSsoError) return failure(error.status, error.code, error.message);
    return failure(503, "HUB_UNAVAILABLE", "HUB 登录服务暂时不可用。");
  }
}
