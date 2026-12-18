import { FamilyServiceError, getFamilyGrant, getViewerFamilyGrants, assertFamilyGrantsCurrent } from "./family-share-service";
import { loadFamilyMedia } from "./family-share-library";
import type { FamilyMediaPage, FamilyOverview, FamilyGrantStateView } from "./family-share-types";
export function parseFamilyPage(raw: string | null, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === null) return fallback;
  if (!/^[1-9][0-9]{0,15}$/.test(raw)) throw new FamilyServiceError(400, "VALIDATION_FAILED", "validation", "分页参数无效。");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > max) throw new FamilyServiceError(400, "VALIDATION_FAILED", "validation", "分页参数无效。");
  return value;
}
export async function familyMediaPage(viewerId: string, grantId: string, allowProxyStreams: boolean, page: number, pageSize: number): Promise<FamilyMediaPage> {
  const grant = await getFamilyGrant(viewerId, grantId);
  if (grant.grantState !== "active") throw new FamilyServiceError(403, "SHARE_REVOKED", "authorization", "该共享权限已撤销。");
  let items;
  try { items = await loadFamilyMedia(viewerId, grant, allowProxyStreams); }
  catch (error) { if (error instanceof FamilyServiceError) throw error; throw new FamilyServiceError(503, "MEDIA_LOAD_FAILED", "unavailable", "媒体加载失败，请重试。"); }
  await assertFamilyGrantsCurrent(viewerId, [grant]);
  const start = (page - 1) * pageSize;
  return { grantId, grantVersion: grant.grantVersion, items: Number.isSafeInteger(start) ? items.slice(start, start + pageSize) : [], total: items.length, page, pageSize };
}
export async function familyOverview(viewerId: string, allowProxyStreams: boolean): Promise<FamilyOverview> {
  const grants = await getViewerFamilyGrants(viewerId);
  const views: FamilyGrantStateView[] = [];
  const active = grants.filter(g => g.grantState === "active");
  // Bounded DB/resource work without creating a product playback limit.
  for (const grant of grants) {
    if (grant.grantState === "revoked") { views.push({ ...grant, mediaState: null, totalMedia: null }); continue; }
    const page = await familyMediaPage(viewerId, grant.grantId, allowProxyStreams, 1, 1);
    views.push({ ...grant, grantVersion: page.grantVersion, mediaState: page.total === 0 ? "empty" : "ready", totalMedia: page.total });
  }
  if (active.length) await assertFamilyGrantsCurrent(viewerId, active);
  return { sharingState: grants.length === 0 ? "none" : active.length ? "active" : "revoked", grants: views };
}
