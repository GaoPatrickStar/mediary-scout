import { Suspense } from "react";
import { connection } from "next/server";
import { LoaderCircle } from "lucide-react";
import { LoginClient } from "./login-client";

/**
 * Login route (server wrapper): reads the CN-02 env switches at request time and hands
 * `?hub_error=<CODE>` to the client form. `connection()` FIRST so cacheComponents never
 * bakes the build-time env (multi-user / HUB SSO) into a static shell.
 */
export default function LoginPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <Suspense fallback={<LoginLoading />}>
      <LoginScreen searchParams={searchParams} />
    </Suspense>
  );
}

function LoginLoading() {
  return (
    <main style={{ maxWidth: 360, margin: "14vh auto", padding: "0 20px" }}>
      <div className="panel" style={{ textAlign: "center" }} aria-busy="true">
        <LoaderCircle size={16} className="spin" aria-label="加载中" />
      </div>
    </main>
  );
}

async function LoginScreen({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>> | undefined;
}) {
  await connection();
  const params = (await searchParams) ?? {};
  const rawError = params["hub_error"];
  const hubError = typeof rawError === "string" ? rawError : null;
  const hubSsoEnabled = process.env.MEDIA_TRACK_HUB_SSO_ENABLED === "1";
  const ownerFallback = process.env.HUB_SSO_OWNER_FALLBACK !== "0";
  return (
    <LoginClient
      hubSsoEnabled={hubSsoEnabled}
      ownerFallback={ownerFallback}
      hubError={hubError}
    />
  );
}
