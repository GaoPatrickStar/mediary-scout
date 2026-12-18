import { NextRequest } from "next/server";
import { requireFamilyOwner, runFamilyRoute, familyJson, familyQuery, familyKey, familyBody } from "../../../../lib/family-share-http";
import { listFamilyGrants, grantFamilyStorage } from "../../../../lib/family-share-service";
import { grantSchema } from "../../../../lib/family-share-schemas";
export const runtime = "nodejs";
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
    const body = await familyBody(request, grantSchema);
    return familyJson(await grantFamilyStorage(c.actorId, key, c.requestId, body));
  });
}
