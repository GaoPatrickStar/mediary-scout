import { createHash } from "node:crypto";
import { VIRTUAL_EMBY_SETTING_KEYS } from "@media-track/workflow";
import { getFamilyStore } from "./family-share-store";

/** Internal generation identity only: never return/log a raw token or fingerprint. */
export function fingerprintEmbyMasterToken(token: unknown): string | null {
  if (typeof token !== "string" || token.length === 0) return null;
  return createHash("sha256").update("scout-family-master-token-v1\0").update(token).digest("hex");
}
export async function currentEmbyMasterFingerprint(viewerId: string): Promise<string | null> {
  return getFamilyStore().read(async tx => {
    const rows = await tx.query("SELECT value FROM account_settings WHERE account_id=$1 AND key=$2", [viewerId, VIRTUAL_EMBY_SETTING_KEYS.token]);
    return fingerprintEmbyMasterToken(rows[0]?.value);
  });
}
