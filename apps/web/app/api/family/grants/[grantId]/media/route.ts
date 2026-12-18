import { NextRequest } from "next/server";
import { runFamilyRoute, familyJson, familyQuery, familyUuid } from "../../../../../../lib/family-share-http";
import { familyMediaPage, parseFamilyPage } from "../../../../../../lib/family-share-media";
import { isRemoteRequest } from "../../../../../../lib/workflow-runtime";
export const runtime = "nodejs";
export async function GET(request: NextRequest, context: { params: Promise<{ grantId: string }> }) { return runFamilyRoute(request, async c => { const params = familyQuery(request, ["page", "pageSize"]); const page = parseFamilyPage(params.get("page"), 1); const pageSize = parseFamilyPage(params.get("pageSize"), 20, 100); const id = familyUuid.parse((await context.params).grantId); return familyJson(await familyMediaPage(c.actorId, id, !isRemoteRequest(request.headers), page, pageSize)); }); }
