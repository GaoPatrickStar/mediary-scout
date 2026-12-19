import { NextRequest } from "next/server";
import { requireFamilyOwner, runFamilyRoute, familyJson, familyQuery } from "../../../../lib/family-share-http";
import { FamilyServiceError } from "../../../../lib/family-share-service";
import { HubSsoError, isHubSsoEnabled, listHubMembers } from "../../../../lib/hub-sso";

export async function GET(request: NextRequest) {
  return runFamilyRoute(request, async c => {
    requireFamilyOwner(c);
    familyQuery(request, []);
    if (!isHubSsoEnabled()) throw new FamilyServiceError(404, "RESOURCE_NOT_FOUND", "authorization", "资源不存在或不可访问。");
    try {
      return familyJson(await listHubMembers());
    } catch (error) {
      if (error instanceof HubSsoError) throw new FamilyServiceError(error.status, error.code, error.category, error.message);
      throw error;
    }
  });
}
