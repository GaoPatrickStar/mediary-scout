import { NextRequest } from "next/server";
import { runFamilyRoute, familyJson, familyQuery, familyUuid } from "../../../../../lib/family-share-http";
import { getFamilyGrant } from "../../../../../lib/family-share-service";
export const runtime = "nodejs";
export async function GET(request: NextRequest, context: { params: Promise<{ grantId: string }> }) { return runFamilyRoute(request, async c => { familyQuery(request, []); return familyJson(await getFamilyGrant(c.actorId, familyUuid.parse((await context.params).grantId))); }); }
