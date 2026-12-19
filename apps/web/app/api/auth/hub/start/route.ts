import { NextResponse, connection, type NextRequest } from "next/server";
import {
  HUB_STATE_COOKIE,
  HUB_STATE_MAX_AGE,
  getHubSsoConfig,
  hubStartUrl,
  isHubSsoEnabled,
  randomHubState,
  safeNextPath,
  sealHubState,
} from "../../../../../lib/hub-sso";
import { isCookieSecure } from "../../../../../lib/workflow-runtime";

export async function GET(request: NextRequest) {
  await connection();
  if (!isHubSsoEnabled()) {
    return NextResponse.json({ error: { code: "NOT_FOUND", message: "HUB SSO 未开启。" } }, { status: 404 });
  }
  try {
    const config = getHubSsoConfig(`${request.nextUrl.origin}/api/auth/hub/callback`);
    const generated = randomHubState();
    const state = { state: generated.state, verifier: generated.verifier, next: safeNextPath(request.nextUrl.searchParams.get("next")) };
    const sealed = await sealHubState(state);
    const response = NextResponse.redirect(hubStartUrl(config, generated.challenge, generated.state), 302);
    response.cookies.set(HUB_STATE_COOKIE, sealed, {
      httpOnly: true,
      sameSite: "lax",
      secure: isCookieSecure(request),
      path: "/api/auth/hub",
      maxAge: HUB_STATE_MAX_AGE,
    });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    console.info(JSON.stringify({ event: "hub_sso_start_failed" }));
    return NextResponse.json({ error: { code: "HUB_UNAVAILABLE", message: "HUB 登录服务暂时不可用。" } }, { status: 503, headers: { "Cache-Control": "private, no-store" } });
  }
}
