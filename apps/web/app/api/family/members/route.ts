import { NextRequest } from "next/server";
import { requireFamilyOwner, runFamilyRoute, familyJson, familyQuery, familyKey, familyBody, familyDigestSecret } from "../../../../lib/family-share-http";
import { FamilyServiceError, listFamilyMembers, createFamilyMember } from "../../../../lib/family-share-service";
import { createMemberSchema } from "../../../../lib/family-share-schemas";
import { isHubSsoEnabled } from "../../../../lib/hub-sso";
export async function GET(request: NextRequest) {
  return runFamilyRoute(request, async c => {
    requireFamilyOwner(c);
    familyQuery(request, []);
    return familyJson(await listFamilyMembers(c.actorId));
  });
}
export async function POST(request: NextRequest) {
  return runFamilyRoute(request, async c => {
    requireFamilyOwner(c);
    familyQuery(request, []);
    if (isHubSsoEnabled()) throw new FamilyServiceError(410, "MEMBER_MANAGEMENT_MOVED_TO_HUB", "conflict", "成员生命周期由 HUB 管理。");
    const key = familyKey(request);
    const body = await familyBody(request, createMemberSchema);
    return familyJson(await createFamilyMember(c.actorId, key, c.requestId, body, await familyDigestSecret()), 201);
  });
}
