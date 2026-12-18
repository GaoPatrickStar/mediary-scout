import { NextRequest } from "next/server";
import { requireFamilyOwner, runFamilyRoute, familyJson, familyQuery, familyKey, familyBody, familyDigestSecret } from "../../../../lib/family-share-http";
import { listFamilyMembers, createFamilyMember } from "../../../../lib/family-share-service";
import { createMemberSchema } from "../../../../lib/family-share-schemas";
export const runtime = "nodejs";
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
    const key = familyKey(request);
    const body = await familyBody(request, createMemberSchema);
    return familyJson(await createFamilyMember(c.actorId, key, c.requestId, body, await familyDigestSecret()), 201);
  });
}
