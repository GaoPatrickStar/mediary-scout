import { NextRequest } from "next/server";
import { requireFamilyOwner, runFamilyRoute, familyJson, familyQuery, familyKey, familyBody } from "../../../../lib/family-share-http";
import { FamilyServiceError, listFamilyGrants, grantFamilyStorage } from "../../../../lib/family-share-service";
import { grantSchema } from "../../../../lib/family-share-schemas";
import type { FamilyGrantTargetPayload } from "../../../../lib/family-share-types";
import { HubSsoError, getHubIdentityForGrant, isHubSsoEnabled } from "../../../../lib/hub-sso";

export async function GET(request: NextRequest) {
  return runFamilyRoute(request, async c => {
    requireFamilyOwner(c);
    familyQuery(request, []);
    return familyJson(await listFamilyGrants(c.actorId));
  });
}
export async function POST(request: NextRequest) {
  return runFamilyRoute(request, async c => {
    requireFamilyOwner(c);
    familyQuery(request, []);
    const key = familyKey(request);
    const body = (await familyBody(request, grantSchema)) as FamilyGrantTargetPayload;
    if ("hubUserId" in body) {
      if (!isHubSsoEnabled()) {
        throw new FamilyServiceError(409, "HUB_SSO_DISABLED", "conflict", "HUB 登录未启用，请使用 memberId 授权。");
      }
      let identity;
      try {
        identity = await getHubIdentityForGrant(body.hubUserId);
      } catch (error) {
        if (error instanceof HubSsoError) throw new FamilyServiceError(error.status, error.code, error.category, error.message);
        throw error;
      }
      const hubMember = { id: identity.id, username: identity.username, name: identity.name, enabled: identity.enabled };
      return familyJson(await grantFamilyStorage(c.actorId, key, c.requestId, body, hubMember));
    }
    return familyJson(await grantFamilyStorage(c.actorId, key, c.requestId, body));
  });
}
