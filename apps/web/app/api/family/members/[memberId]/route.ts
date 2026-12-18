import { NextRequest } from "next/server";
import { requireFamilyOwner, runFamilyRoute, familyJson, familyQuery, familyKey, familyBody, familyId } from "../../../../../lib/family-share-http";
import { setFamilyMemberStatusWithOutcome } from "../../../../../lib/family-share-service";
import { memberStatusSchema } from "../../../../../lib/family-share-schemas";
import { cancelFamilyViewerStreams } from "../../../../../lib/family-share-streams";
export const runtime = "nodejs";
export async function PATCH(request: NextRequest, context: { params: Promise<{ memberId: string }> }) {
  return runFamilyRoute(request, async c => {
    requireFamilyOwner(c);
    familyQuery(request, []);
    const id = familyId.parse((await context.params).memberId);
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
