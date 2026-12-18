import { NextRequest } from "next/server";
import { runFamilyRoute, familyJson, familyQuery } from "../../../../lib/family-share-http";
import { familyOverview } from "../../../../lib/family-share-media";
import { isRemoteRequest } from "../../../../lib/workflow-runtime";
export const runtime = "nodejs";
export async function GET(request: NextRequest) { return runFamilyRoute(request, async c => { familyQuery(request, []); return familyJson(await familyOverview(c.actorId, !isRemoteRequest(request.headers))); }); }
