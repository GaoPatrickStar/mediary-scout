import {
  DRIVE_ORDER_SETTING_KEY,
  loadAccountCatalog,
  parseEmbyItemId,
  type PlaybackProgress,
  type WorkflowRepository,
} from "@media-track/workflow";
import { getWorkflowRepository } from "./workflow-runtime";
import { assertFamilyGrantsCurrent, FamilyServiceError, isFamilySchemaReady } from "./family-share-service";
import { type FamilySql } from "./family-share-store";
import type { FamilyGrant, FamilyMediaItem } from "./family-share-types";

export class FamilyEmbyError extends FamilyServiceError {
  constructor(status: number, code: string) { super(status, code, status === 503 ? "unavailable" : status === 401 ? "authentication" : status === 400 ? "validation" : "authorization", "资源不存在或暂不可访问。"); }
}

/** No schema creation and no is_disabled read until the explicit migration marker exists. */
export async function familyEmbySchemaEnabled(repo: WorkflowRepository): Promise<boolean> {
  if (process.env.MEDIA_TRACK_MULTI_USER !== "1") return false;
  void repo;
  return isFamilySchemaReady();
}

/** Only resources are remapped; authentication, settings tokens and progress stay viewer-owned. */
export function createFamilyLibraryRepository(
  repo: WorkflowRepository, viewerId: string, ownerId: string, grants: readonly FamilyGrant[],
): WorkflowRepository {
  const allowed = new Set(grants.filter((g) => g.grantState === "active" && g.ownerId === ownerId && g.memberId === viewerId).map((g) => g.storageId));
  const states = async () => {
    if (!allowed.size) return [];
    const owned = await repo.listTrackedSeasonStates({ accountId: ownerId, connectedStorageId: null });
    const ids = [...new Set(owned.map((st) => st.season.id))];
    const copies = ids.length && repo.listEpisodeCopiesForSeasons ? await repo.listEpisodeCopiesForSeasons(ids)
      : ids.length && repo.listEpisodeCopies ? (await Promise.all(ids.map((id) => repo.listEpisodeCopies!(id)))).flat() : [];
    // A tracked row may be on another owner drive while its explicit physical copy
    // is on the granted drive. Keep that anchor, but never an unrelated owner row.
    const anchors = new Set(copies.filter((copy) => allowed.has(copy.storageId)).map((copy) => copy.trackedSeasonId));
    return owned.filter((st) => (st.connectedStorageId !== null && allowed.has(st.connectedStorageId)) || anchors.has(st.season.id));
  };
  const ownedSeasonIds = async () => new Set((await states()).map((st) => st.season.id));
  const overrides: Partial<WorkflowRepository> = {
    listTrackedSeasonStates: async () => states(),
    listAllTrackedSeasonStates: async () => states(),
    listConnectedStorages: async () => (await repo.listConnectedStorages(ownerId)).filter((s) => s.accountId === ownerId && allowed.has(s.id)),
    getAccountSetting: (id, key) => repo.getAccountSetting(key === DRIVE_ORDER_SETTING_KEY ? ownerId : id, key),
    listPlaybackProgress: async (_id, filter) => repo.listPlaybackProgress ? repo.listPlaybackProgress(viewerId, filter) : [],
    getPlaybackProgress: async (input) => repo.getPlaybackProgress ? repo.getPlaybackProgress({ ...input, accountId: viewerId }) : null,
    upsertPlaybackProgress: async () => { throw new FamilyEmbyError(503, "AUTHORIZATION_UNAVAILABLE"); },
    listEpisodeCopies: async (id) => {
      if (!(await ownedSeasonIds()).has(id) || !repo.listEpisodeCopies) return [];
      return (await repo.listEpisodeCopies(id)).filter((c) => allowed.has(c.storageId));
    },
    listEpisodeCopiesForSeasons: async (ids) => {
      const owned = await ownedSeasonIds();
      const scoped = ids.filter((id) => owned.has(id));
      if (!scoped.length) return [];
      const copies = repo.listEpisodeCopiesForSeasons ? await repo.listEpisodeCopiesForSeasons(scoped)
        : repo.listEpisodeCopies ? (await Promise.all(scoped.map((id) => repo.listEpisodeCopies!(id)))).flat() : [];
      return copies.filter((c) => allowed.has(c.storageId));
    },
    listLocalSubtitles: async (input) => repo.listLocalSubtitles ? repo.listLocalSubtitles({ ...input, accountId: ownerId }) : [],
  };
  return new Proxy(repo, { get(target, key) {
    const value = Reflect.get(overrides, key) ?? Reflect.get(target, key);
    return typeof value === "function" ? value.bind(key in overrides ? overrides : target) : value;
  } });
}

/** Real inventory and the existing catalog's ID, tombstone and remote-visibility rules. */
export async function loadFamilyMedia(viewerId: string, grant: FamilyGrant, allowProxyStreams: boolean): Promise<FamilyMediaItem[]> {
  if (grant.grantState !== "active") throw new FamilyEmbyError(403, "SHARE_REVOKED");
  if (viewerId !== grant.memberId && viewerId !== grant.ownerId) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
  await assertFamilyGrantsCurrent(viewerId, [grant]);
  const base = getWorkflowRepository();
  const scoped = createFamilyLibraryRepository(base, grant.memberId, grant.ownerId, [grant]);
  let catalog: Awaited<ReturnType<typeof loadAccountCatalog>>;
  try { catalog = await loadAccountCatalog(scoped, viewerId, { allowProxyStreams }); }
  catch { throw new FamilyEmbyError(503, "MEDIA_LOAD_FAILED"); }
  const items: FamilyMediaItem[] = [
    ...catalog.movies.map((m) => ({ itemId: m.id, name: m.title.title, mediaType: "movie" as const })),
    ...[...catalog.tvSeries, ...catalog.animeSeries].map((s) => ({ itemId: s.id, name: s.title.title,
      mediaType: s.mediaType === "anime" ? "anime" as const : s.enrichment?.genres.some((g) => ["真人秀", "脱口秀", "综艺", "reality", "talk", "reality tv", "talk show"].includes(g.trim().toLowerCase())) ? "variety" as const : "tv" as const })),
  ];
  await assertFamilyGrantsCurrent(viewerId, [grant]);
  return items.sort((a, b) => a.itemId.localeCompare(b.itemId));
}

function record(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

/** Recheck the selected physical copy inside the same locked transaction as progress. */
export async function assertFamilyCopyInTransaction(tx: FamilySql, ownerId: string, itemId: string, copy: {
  storage: { id: string }; trackedSeasonId: string; fileId: string; episodeCode: string;
}): Promise<void> {
  const ref = parseEmbyItemId(itemId);
  if (!ref || (ref.kind !== "movie" && ref.kind !== "episode")) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
  const rows = await tx.query("SELECT ts.payload AS season, mt.payload AS title FROM tracked_seasons ts JOIN media_titles mt ON mt.id=ts.media_title_id JOIN connected_storages cs ON cs.id=$3 AND cs.account_id=ts.account_id AND cs.status='active' WHERE ts.id=$1 AND ts.account_id=$2", [copy.trackedSeasonId, ownerId, copy.storage.id]);
  const row = rows[0];
  if (!row) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
  const title = record(row.title), season = record(row.season);
  if (title.tmdbId !== ref.tmdbId || title.type !== (ref.kind === "movie" ? "movie" : ref.mediaType) || (ref.kind === "episode" && season.seasonNumber !== ref.seasonNumber)) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
  const copies = await tx.query("SELECT file_ids, file_status FROM episode_copies WHERE tracked_season_id=$1 AND episode_code=$2 AND storage_id=$3", [copy.trackedSeasonId, copy.episodeCode, copy.storage.id]);
  if (copies.some((c) => c.file_status === "missing_on_drive")) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
  if (copies.some((c) => { const ids = typeof c.file_ids === "string" ? JSON.parse(c.file_ids) as unknown : c.file_ids; return Array.isArray(ids) && ids.includes(copy.fileId); })) return;
  const episodes = await tx.query("SELECT e.payload FROM episode_states e JOIN tracked_seasons ts ON ts.id=e.tracked_season_id AND ts.connected_storage_id=e.connected_storage_id WHERE e.tracked_season_id=$1 AND e.episode_code=$2 AND e.connected_storage_id=$3 AND ts.account_id=$4", [copy.trackedSeasonId, copy.episodeCode, copy.storage.id, ownerId]);
  if (!episodes.some((e) => { const ep = record(e.payload); return ep.obtained === true && Array.isArray(ep.verifiedFileIds) && ep.verifiedFileIds.includes(copy.fileId); })) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
}

export function familyProgressRepository(repo: WorkflowRepository, tx: FamilySql, viewerId: string): WorkflowRepository {
  const overrides: Partial<WorkflowRepository> = {
    getPlaybackProgress: async (input) => {
      const rows = await tx.query("SELECT * FROM playback_progress WHERE account_id=$1 AND tmdb_id=$2 AND media_type=$3 AND season_number=$4 AND episode_number=$5", [viewerId, input.tmdbId, input.mediaType, input.seasonNumber, input.episodeNumber]);
      const r = rows[0];
      return r ? { accountId: viewerId, tmdbId: Number(r.tmdb_id), mediaType: input.mediaType, seasonNumber: Number(r.season_number), episodeNumber: Number(r.episode_number), positionTicks: Number(r.position_ticks), durationTicks: Number(r.duration_ticks), played: r.played === true || r.played === 1 || r.played === 1n, playCount: Number(r.play_count), lastPlayedAt: String(r.last_played_at) } : null;
    },
    upsertPlaybackProgress: async (p: PlaybackProgress) => {
      if (p.accountId !== viewerId || ![p.positionTicks, p.durationTicks, p.playCount].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new FamilyEmbyError(400, "VALIDATION_FAILED");
      await tx.query("INSERT INTO playback_progress (account_id,tmdb_id,media_type,season_number,episode_number,position_ticks,duration_ticks,played,play_count,last_played_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (account_id,tmdb_id,media_type,season_number,episode_number) DO UPDATE SET position_ticks=EXCLUDED.position_ticks,duration_ticks=EXCLUDED.duration_ticks,played=EXCLUDED.played,play_count=EXCLUDED.play_count,last_played_at=EXCLUDED.last_played_at", [viewerId, p.tmdbId, p.mediaType, p.seasonNumber, p.episodeNumber, p.positionTicks, p.durationTicks, tx.dialect === "sqlite" ? (p.played ? 1 : 0) : p.played, p.playCount, p.lastPlayedAt]);
    },
  };
  return new Proxy(repo, { get(target, key) { const value = Reflect.get(overrides, key) ?? Reflect.get(target, key); return typeof value === "function" ? value.bind(key in overrides ? overrides : target) : value; } });
}
