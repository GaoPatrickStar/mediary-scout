import { NextRequest } from "next/server";
import { requireFamilyOwner, runFamilyRoute, familyJson, familyQuery, familyKey, familyBody, familyUuid } from "../../../../../../lib/family-share-http";
import { revokeFamilyGrant } from "../../../../../../lib/family-share-service";
import { revokeSchema } from "../../../../../../lib/family-share-schemas";
import { afterCommittedShareRevoke } from "../../../../../../lib/family-share-notify";
export const runtime = "nodejs";
export async function POST(request: NextRequest, context: { params: Promise<{ grantId: string }> }) {
  return runFamilyRoute(request, async c => {
    requireFamilyOwner(c);
    familyQuery(request, []);
    const id = familyUuid.parse((await context.params).grantId);
    const key = familyKey(request);
    const body = await familyBody(request, revokeSchema);
    const { result, replayed } = await revokeFamilyGrant(c.actorId, key, c.requestId, id, body);
    if (!replayed) {
      try {
        afterCommittedShareRevoke({ committed: true, requestId: c.requestId, operationId: result.operationId,
          grantId: result.grantId, grantVersion: result.grantVersion, replayed: false }, request.headers);
      } catch {
        console.info(JSON.stringify({ event: "share_revoke_notify_failed", requestId: c.requestId,
          operationId: result.operationId, grantId: result.grantId }));
      }
    }
    return familyJson(result);
  });
}
