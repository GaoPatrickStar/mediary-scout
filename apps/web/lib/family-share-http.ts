import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSessionSecret, getWorkflowRepository, resolveSessionAccountId, SESSION_COOKIE_NAME } from "./workflow-runtime";
import { FamilyServiceError, getFamilyAccount, isFamilySchemaReady } from "./family-share-service";
import { TransactionFailure } from "./family-share-store";
import type { FamilyOperationResult } from "./family-share-types";

const NO_STORE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
export const familyId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const familyUuid = z.string().uuid();
export const familyVersion = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= 9223372036854775807n);
const keySchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
export interface FamilyHttpContext { actorId: string; isOwner: boolean; requestId: string; request: NextRequest; }
export function requireFamilyOwner(context: FamilyHttpContext): void {
  if (!context.isOwner) throw new FamilyServiceError(403, "OWNER_REQUIRED", "authorization", "仅拥有者可执行此操作。");
}
export function familyKey(request: NextRequest): string {
  const key = request.headers.get("Idempotency-Key");
  if (!key) throw new FamilyServiceError(400, "IDEMPOTENCY_KEY_REQUIRED", "validation", "缺少幂等请求标识。");
  return keySchema.parse(key);
}
export function familyQuery(request: NextRequest, allowed: readonly string[]): URLSearchParams {
  const params = request.nextUrl.searchParams;
  for (const name of params.keys()) {
    if (!allowed.includes(name) || params.getAll(name).length !== 1) throw new FamilyServiceError(400, "VALIDATION_FAILED", "validation", "查询参数无效。");
  }
  return params;
}
function assertSameOrigin(request: NextRequest): void {
  const raw = request.headers.get("origin");
  if (!raw) throw new FamilyServiceError(403, "CSRF_REJECTED", "authorization", "请求来源未获准。");
  let origin: string;
  try {
    const value = new URL(raw);
    if (!["http:", "https:"].includes(value.protocol) || value.username || value.password || value.pathname !== "/" || value.search || value.hash) throw new Error("invalid origin");
    origin = value.origin;
  } catch { throw new FamilyServiceError(403, "CSRF_REJECTED", "authorization", "请求来源未获准。"); }
  const allowed = new Set<string>();
  // Next's URL can use the listener hostname. Actual Host is the browser-facing
  // authority; X-Forwarded-* is never an authentication or CSRF trust source.
  const host = request.headers.get("host");
  if (host && host.length <= 255 && !/[\s/@\\?#]/.test(host) && ["http:", "https:"].includes(request.nextUrl.protocol)) {
    try {
      const target = new URL(`${request.nextUrl.protocol}//${host}`);
      if (!target.username && !target.password && target.pathname === "/" && !target.search && !target.hash) allowed.add(target.origin);
    } catch { /* invalid Host grants nothing */ }
  }
  for (const entry of (process.env.MEDIA_TRACK_ALLOWED_ORIGINS ?? "").split(",")) {
    if (!entry.trim()) continue;
    for (const candidate of entry.includes("://") ? [entry.trim()] : [`https://${entry.trim()}`, `http://${entry.trim()}`]) {
      try { const url = new URL(candidate); if (!url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) allowed.add(url.origin); } catch { /* invalid configured origin grants nothing */ }
    }
  }
  if (!allowed.has(origin)) throw new FamilyServiceError(403, "CSRF_REJECTED", "authorization", "请求来源未获准。");
}
export async function familyBody<T>(request: NextRequest, schema: z.ZodType<T>): Promise<T> {
  assertSameOrigin(request);
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new FamilyServiceError(400, "VALIDATION_FAILED", "validation", "请求必须为 JSON。");
  const reader = request.body?.getReader();
  if (!reader) throw new FamilyServiceError(400, "VALIDATION_FAILED", "validation", "请求内容无效。");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 16384) { await reader.cancel(); throw new FamilyServiceError(400, "VALIDATION_FAILED", "validation", "请求内容超出限制。"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new FamilyServiceError(400, "VALIDATION_FAILED", "validation", "请求内容无效。"); }
  return schema.parse(body);
}
export async function familyDigestSecret(): Promise<string> {
  // Use the existing stable identity secret, not a per-request random HMAC key.
  const configured = process.env.MEDIA_TRACK_SESSION_SECRET?.trim();
  if (configured) return configured;
  await getSessionSecret();
  // Read the persisted winner rather than a possibly stale per-context cache.
  const persisted = (await getWorkflowRepository().getSetting("session_secret"))?.trim();
  if (!persisted) throw new FamilyServiceError(503, "AUTHORIZATION_UNAVAILABLE", "unavailable", "可信身份配置尚未就绪。");
  return persisted;
}
export function familyJson(data: unknown, status = 200): NextResponse { return NextResponse.json(data, { status, headers: NO_STORE }); }
export async function runFamilyRoute(request: NextRequest, action: (ctx: FamilyHttpContext) => Promise<NextResponse>): Promise<NextResponse> {
  const requestId = randomUUID();
  try {
    const signed = request.cookies.get(SESSION_COOKIE_NAME)?.value;
    const actorId = signed ? await resolveSessionAccountId(signed) : null;
    if (!actorId) throw new FamilyServiceError(401, "UNAUTHENTICATED", "authentication", "请先登录。");
    const account = await getFamilyAccount(actorId);
    if (!account || account.isDisabled) throw new FamilyServiceError(401, "ACCOUNT_DISABLED", "authentication", "账号不可用。");
    if (!(await isFamilySchemaReady())) throw new FamilyServiceError(503, "AUTHORIZATION_UNAVAILABLE", "unavailable", "家庭授权服务尚未就绪。");
    return await action({ actorId, isOwner: account.isOwner, requestId, request });
  } catch (error) {
    let status = 503;
    let code = "AUTHORIZATION_UNAVAILABLE";
    let category = "unavailable";
    let message = "服务暂不可用，请稍后重试。";
    let operation: FamilyOperationResult | null = null;
    if (error instanceof FamilyServiceError) {
      ({ status, code, category, message } = error);
      operation = error.operation ?? null;
    } else if (error instanceof z.ZodError) {
      status = 400; code = "VALIDATION_FAILED"; category = "validation"; message = "请求参数无效。";
    } else if (error instanceof TransactionFailure) {
      code = error.outcome === "unknown" ? "OPERATION_OUTCOME_UNKNOWN" : "OPERATION_NOT_COMMITTED";
      message = error.outcome === "unknown" ? "操作结果待确认，请使用原请求核实。" : "操作未完成，请刷新状态后重试。";
    }
    if (operation) operation = { ...operation, requestId };
    console.info(JSON.stringify({ event: "family_api_error", requestId, code, status }));
    return familyJson({ error: { code, category, message, requestId, operation } }, status);
  }
}
