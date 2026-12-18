import { NextRequest } from "next/server";
import { runFamilyRoute, familyJson, familyQuery, familyKey } from "../../../../../lib/family-share-http";
import { getFamilyOperationByKey, FamilyServiceError } from "../../../../../lib/family-share-service";
export const runtime = "nodejs";
export async function GET(request: NextRequest) { return runFamilyRoute(request, async c => { const params = familyQuery(request, ["operationType"]); const type = params.get("operationType"); if (type !== "share_grant" && type !== "share_revoke") throw new FamilyServiceError(400, "VALIDATION_FAILED", "validation", "操作类型无效。"); return familyJson(await getFamilyOperationByKey(c.actorId, type, familyKey(request), c.requestId)); }); }
