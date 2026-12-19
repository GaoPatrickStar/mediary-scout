import { NextRequest } from "next/server";
import {
  requireFamilyOwner,
  runFamilyRoute,
  familyJson,
  familyQuery,
  familyKey,
  familyBody,
  familyId,
} from "../../../../../lib/family-share-http";
import { FamilyServiceError, setFamilyMemberStatusWithOutcome } from "../../../../../lib/family-share-service";
import { memberStatusSchema } from "../../../../../lib/family-share-schemas";
import { cancelFamilyViewerStreams } from "../../../../../lib/family-share-streams";
import { isHubManagedAccount, isHubSsoEnabled } from "../../../../../lib/hub-sso";
export async function PATCH(request: NextRequest, context: { params: Promise<{ memberId: string }> }) {
  return runFamilyRoute(request, async c => {
    requireFamilyOwner(c);
    familyQuery(request, []);
    const id = familyId.parse((await context.params).memberId);
    if (isHubSsoEnabled() && await isHubManagedAccount(id)) {
      throw new FamilyServiceError(409, "HUB_MANAGED", "conflict", "该成员由 HUB 管理，请在 HUB 停用。");
    }
    const key = familyKey(request);
    const body = await familyBody(request, memberStatusSchema);
    const { member: result, replayed, revokedFingerprint } = await setFamilyMemberStatusWithOutcome(c.actorId, key, c.requestId, id, body);
    if (!replayed && result.isDisabled && revokedFingerprint) {
      try { cancelFamilyViewerStreams(id, revokedFingerprint); }
      catch { console.info(JSON.stringify({ event: "family_member_stream_cancel_failed", requestId: c.requestId })); }
    }
    return familyJson(result);
  });
}
