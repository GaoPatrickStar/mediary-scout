import { NextResponse, connection, type NextRequest } from "next/server";
import {
  HUB_STATE_COOKIE,
  HubSsoError,
  exchangeHubCode,
  getHubSsoConfig,
  isHubSsoEnabled,
  openHubState,
  resolveHubLoginAccount,
} from "../../../../../lib/hub-sso";
import { SESSION_COOKIE_NAME, createLoginSession, isCookieSecure } from "../../../../../lib/workflow-runtime";

const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

function failure(request: NextRequest, code: string): NextResponse {
  void request;
  const response = new NextResponse(null, { status: 303, headers: { location: `/login?hub_error=${encodeURIComponent(code)}` } });
  response.cookies.set(HUB_STATE_COOKIE, "", { httpOnly: true, sameSite: "lax", path: "/api/auth/hub", maxAge: 0 });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export async function GET(request: NextRequest) {
  await connection();
  if (!isHubSsoEnabled()) {
    return NextResponse.json({ error: { code: "NOT_FOUND", message: "HUB SSO 未开启。" } }, { status: 404 });
  }
  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  const saved = await openHubState(request.cookies.get(HUB_STATE_COOKIE)?.value);
  if (!code || !state || !saved || saved.state !== state) return failure(request, "HUB_STATE_INVALID");
  try {
    const target = new URL(saved.next, request.url);
    if (target.origin !== request.nextUrl.origin) return failure(request, "HUB_STATE_INVALID");
    const config = getHubSsoConfig(`${request.nextUrl.origin}/api/auth/hub/callback`);
    const identity = await exchangeHubCode({ code, redirectUri: config.redirectUri, codeVerifier: saved.verifier });
    const account = await resolveHubLoginAccount(identity);
    const signedCookie = await createLoginSession(account.accountId);
    const response = new NextResponse(null, { status: 303, headers: { location: saved.next } });
    response.cookies.set(SESSION_COOKIE_NAME, signedCookie, {
      httpOnly: true,
      sameSite: "lax",
      secure: isCookieSecure(request),
      path: "/",
      maxAge: SESSION_MAX_AGE,
    });
    response.cookies.set(HUB_STATE_COOKIE, "", { httpOnly: true, sameSite: "lax", path: "/api/auth/hub", maxAge: 0 });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    const code = error instanceof HubSsoError ? error.code : "HUB_AUTH_FAILED";
    return failure(request, code);
  }
}
