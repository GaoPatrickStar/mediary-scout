/**
 * Historical library backfill for Virtual Emby (`episode_copies`).
 *
 * Mediary Scout introduced per-copy inventory rows (`episode_copies`) after many
 * users already had dozens or hundreds of movies/seasons stored across their
 * connected drives (`tracked_seasons.storageDirectoryId` + `episode_states.obtained`).
 * Virtual Emby reads playable file IDs from `episode_copies` (with `verifiedFileIds`
 * fallback), so legacy tracked seasons with empty `verifiedFileIds` stay invisible
 * until their existing `storageDirectoryId` folders are indexed once.
 *
 * Invariants:
 *  1. Read-only against cloud drives (`executor.listVideoFiles` only — never mutates
 *     drive files or folders).
 *  2. Respects Intent/Inventory decoupling: NEVER overwrites existing `episode_copies`
 *     rows and NEVER resurrects `file_status = "missing_on_drive"` tombstones.
 *  3. Parallel across distinct drives, strictly sequential within each drive with
 *     gentle pacing so cloud drive rate limits are respected.
 *  4. Fast-stops a single drive on auth errors (`isStorageAuthError`) without
 *     aborting sibling drives.
 */

import type { ConnectedStorage } from "./account-credentials.js";
import type { EpisodeCopy } from "./domain.js";
import type { OfficialEpisodeTitle } from "./episode-code.js";
import { varietyEpisodeCodeFromOfficialTitles } from "./episode-code.js";
import { buildQualityEvidence, serializeQualityEvidence } from "./media-quality.js";
import type { StorageExecutor } from "./ports.js";
import type { TrackedSeasonState, WorkflowRepository } from "./repository.js";
import { inferSeasonFileEpisodeCode } from "./runner-v2.js";
import { isBrandStorageAuthError } from "./storage-auth-error.js";
import { tmdbKindForMediaType } from "./tmdb-enrichment.js";

const DEFAULT_PER_DRIVE_DELAY_MS = 150;
const MAIN_VIDEO_THRESHOLD_BYTES = 100 * 1024 * 1024;
const SAMPLE_FILTER_BYTES = 20 * 1024 * 1024;
const BACKFILL_RUN_ID = "virtual_emby_backfill";
const EXTRA_OR_TRAILER_RE =
  /(?:^|[\s._\-[\]()])(?:trailer|teaser|sample|featurette|behind[\s._-]*the[\s._-]*scenes|making[\s._-]*of|deleted[\s._-]*scenes?|bonus|extras?|preview|promo|ncop|nced)(?:$|[\s._\-[\]()])|(?:预告片?|花絮|片花|特辑|幕后|删减片段|彩蛋)/i;

function isExtraOrTrailerFileName(name: string | undefined): boolean {
  if (!name) return false;
  const stem = name.replace(/\.[A-Za-z0-9]+$/, "");
  return EXTRA_OR_TRAILER_RE.test(stem);
}

export interface VirtualEmbyUnindexedCounts {
  unindexedSeasons: number;
  unindexedMovies: number;
  unindexedSeriesSeasons: number;
}

export interface VirtualEmbyBackfillProgress {
  totalSeasons: number;
  scannedSeasons: number;
  indexedSeasons: number;
  indexedEpisodes: number;
  skippedEmptySeasons: number;
  failedSeasons: number;
  errors: string[];
}

export interface VirtualEmbyBackfillResult extends VirtualEmbyBackfillProgress {
  cancelled: boolean;
  durationMs: number;
}

interface CandidateSeason {
  state: TrackedSeasonState;
  storage: ConnectedStorage;
  /** Episode codes that already have ANY `episode_copies` row (present OR missing_on_drive)
   *  on `(state.season.id, storage.id)`. Never overwritten or resurrected. */
  existingCodes: Set<string>;
  /** Episode codes whose row exists but carries NO `file_ids` — a listing truncated by a
   *  paged drive API leaves these marked obtained but unplayable. Repairable by
   *  `fillEpisodeCopyFileIds` (never by a plain insert, which would hit the conflict). */
  pointerlessCodes: Set<string>;
}

function selectCandidateSeasons(
  allStates: readonly TrackedSeasonState[],
  storages: readonly ConnectedStorage[],
  existingCopies: readonly EpisodeCopy[],
): CandidateSeason[] {
  const activeStorageById = new Map<string, ConnectedStorage>();
  for (const s of storages) {
    if (s.status === "active") {
      activeStorageById.set(s.id, s);
    }
  }

  const eligible: Array<{ state: TrackedSeasonState; storage: ConnectedStorage }> = [];
  for (const state of allStates) {
    if (!state.connectedStorageId) continue;
    const storage = activeStorageById.get(state.connectedStorageId);
    if (!storage) continue;
    if (!state.season.storageDirectoryId.trim()) continue;
    const hasObtained =
      state.episodes.some((ep) => ep.obtained) ||
      (state.title.type === "movie" && state.season.status === "completed");
    if (!hasObtained) continue;
    eligible.push({ state, storage });
  }
  if (eligible.length === 0) return [];

  // Index existing copies by (trackedSeasonId, storageId) -> Set<episodeCode>
  // Note: includes BOTH `present` and `missing_on_drive` rows so tombstones are never resurrected.
  const existingCodesBySeasonStorage = new Map<string, Set<string>>();
  const pointerlessBySeasonStorage = new Map<string, Set<string>>();
  for (const copy of existingCopies) {
    const key = `${copy.trackedSeasonId}::${copy.storageId}`;
    let set = existingCodesBySeasonStorage.get(key);
    if (!set) {
      set = new Set<string>();
      existingCodesBySeasonStorage.set(key, set);
    }
    set.add(copy.episodeCode);
    if (copy.fileIds.length === 0 && copy.fileStatus !== "missing_on_drive") {
      let pointers = pointerlessBySeasonStorage.get(key);
      if (!pointers) {
        pointers = new Set<string>();
        pointerlessBySeasonStorage.set(key, pointers);
      }
      pointers.add(copy.episodeCode);
    }
  }

  const candidates: CandidateSeason[] = [];
  for (const { state, storage } of eligible) {
    const key = `${state.season.id}::${storage.id}`;
    const existingCodes = existingCodesBySeasonStorage.get(key) ?? new Set<string>();
    const pointerlessCodes = pointerlessBySeasonStorage.get(key) ?? new Set<string>();
    if (state.title.type === "movie") {
      // Movie needs backfill only when this (season, storage) has NO episode_copies row at all.
      if (existingCodes.size === 0) {
        candidates.push({ state, storage, existingCodes, pointerlessCodes });
      }
      continue;
    }
    // An obtained episode with no row at all, or with a row that has no file pointers,
    // both need this drive's directory listed.
    const hasUnindexedObtained = state.episodes.some(
      (ep) => ep.obtained && (!existingCodes.has(ep.episodeCode) || pointerlessCodes.has(ep.episodeCode)),
    );
    if (hasUnindexedObtained) {
      candidates.push({ state, storage, existingCodes, pointerlessCodes });
    }
  }
  return candidates;
}

/** Pure in-memory count of unindexed legacy seasons from already-loaded catalog data
 *  (zero extra DB queries when computed alongside `loadVirtualEmbyPlayableCounts`). */
export function countUnindexedSeasonsFromLoadedData(
  allStates: readonly TrackedSeasonState[],
  storages: readonly ConnectedStorage[],
  existingCopies: readonly EpisodeCopy[],
): VirtualEmbyUnindexedCounts {
  const candidates = selectCandidateSeasons(allStates, storages, existingCopies);
  let unindexedMovies = 0;
  let unindexedSeriesSeasons = 0;
  for (const c of candidates) {
    if (c.state.title.type === "movie") {
      unindexedMovies += 1;
    } else {
      unindexedSeriesSeasons += 1;
    }
  }
  return {
    unindexedSeasons: candidates.length,
    unindexedMovies,
    unindexedSeriesSeasons,
  };
}

async function loadCandidateSeasons(
  repository: WorkflowRepository,
  accountId: string,
): Promise<CandidateSeason[]> {
  const [allStates, storages] = await Promise.all([
    repository.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    repository.listConnectedStorages(accountId),
  ]);
  const activeStorageIds = new Set(storages.filter((s) => s.status === "active").map((s) => s.id));
  const distinctSeasonIds = [
    ...new Set(
      allStates
        .filter(
          (st) =>
            Boolean(st.connectedStorageId && activeStorageIds.has(st.connectedStorageId)) &&
            st.season.storageDirectoryId.trim().length > 0,
        )
        .map((st) => st.season.id),
    ),
  ];
  if (distinctSeasonIds.length === 0) return [];

  const existingCopies: EpisodeCopy[] = repository.listEpisodeCopiesForSeasons
    ? await repository.listEpisodeCopiesForSeasons(distinctSeasonIds)
    : repository.listEpisodeCopies
      ? (await Promise.all(distinctSeasonIds.map((id) => repository.listEpisodeCopies!(id)))).flat()
      : [];

  return selectCandidateSeasons(allStates, storages, existingCopies);
}

/** Fast DB-only count of legacy tracked seasons with a known `storageDirectoryId` on an active
 *  drive that have obtained episodes lacking `episode_copies` rows. */
export async function countUnindexedVirtualEmbySeasons(
  repository: WorkflowRepository,
  accountId: string,
): Promise<VirtualEmbyUnindexedCounts> {
  const candidates = await loadCandidateSeasons(repository, accountId);
  let unindexedMovies = 0;
  let unindexedSeriesSeasons = 0;
  for (const c of candidates) {
    if (c.state.title.type === "movie") {
      unindexedMovies += 1;
    } else {
      unindexedSeriesSeasons += 1;
    }
  }
  return {
    unindexedSeasons: candidates.length,
    unindexedMovies,
    unindexedSeriesSeasons,
  };
}

function sortVideosDesc<T extends { id: string; sizeBytes: number }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => {
    const diff = (b.sizeBytes || 0) - (a.sizeBytes || 0);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

function filterOutTinySamples<T extends { id: string; sizeBytes: number }>(sortedDesc: readonly T[]): T[] {
  if (sortedDesc.length <= 1) return [...sortedDesc];
  const largestSize = sortedDesc[0]?.sizeBytes ?? 0;
  if (largestSize < MAIN_VIDEO_THRESHOLD_BYTES) {
    return [...sortedDesc];
  }
  const kept = sortedDesc.filter((f) => (f.sizeBytes || 0) >= SAMPLE_FILTER_BYTES);
  return kept.length > 0 ? kept : [sortedDesc[0]!];
}

/** Official episode titles for every candidate season, keyed `tmdbId::seasonNumber`,
 *  loaded from the persisted TMDB enrichment cache in one pass (no live TMDB call). */
async function loadOfficialEpisodesBySeason(
  repository: WorkflowRepository,
  candidates: readonly CandidateSeason[],
): Promise<Map<string, OfficialEpisodeTitle[]>> {
  const out = new Map<string, OfficialEpisodeTitle[]>();
  if (!repository.listTmdbEnrichments) return out;
  const keys = new Map<string, { tmdbKind: ReturnType<typeof tmdbKindForMediaType>; tmdbId: number }>();
  for (const c of candidates) {
    if (c.state.title.type === "movie") continue;
    keys.set(`${c.state.title.type}::${c.state.title.tmdbId}`, {
      tmdbKind: tmdbKindForMediaType(c.state.title.type),
      tmdbId: c.state.title.tmdbId,
    });
  }
  if (keys.size === 0) return out;
  const rows = await repository.listTmdbEnrichments([...keys.values()]).catch(() => []);
  for (const row of rows) {
    if (row.tmdbKind !== "tv" || !("seasonData" in row) || !row.seasonData) continue;
    const episodes = row.seasonData.episodes;
    if (!episodes || episodes.length === 0) continue;
    out.set(
      `${row.tmdbId}::${row.seasonNumber}`,
      episodes.map((ep) => ({ episodeNumber: ep.episodeNumber, name: ep.name })),
    );
  }
  return out;
}

/** Official episode COUNT of every season before `seasonNumber`, keyed
 *  `tmdbId::seasonNumber`. Lets a 整季连续编号 file name (`S01E24` in a Season 02
 *  folder) be read as this season's E01 instead of being dropped as misfiled. */
async function loadPriorSeasonCountsBySeason(
  repository: WorkflowRepository,
  candidates: readonly CandidateSeason[],
): Promise<Map<string, { seasonNumber: number; episodeCount: number }[]>> {
  const out = new Map<string, { seasonNumber: number; episodeCount: number }[]>();
  if (!repository.listTmdbEnrichments) return out;
  const keys = new Map<string, { tmdbKind: ReturnType<typeof tmdbKindForMediaType>; tmdbId: number }>();
  for (const c of candidates) {
    if (c.state.title.type === "movie" || c.state.season.seasonNumber <= 1) continue;
    keys.set(`${c.state.title.type}::${c.state.title.tmdbId}`, {
      tmdbKind: tmdbKindForMediaType(c.state.title.type),
      tmdbId: c.state.title.tmdbId,
    });
  }
  if (keys.size === 0) return out;
  const rows = await repository.listTmdbEnrichments([...keys.values()]).catch(() => []);
  const countsByTmdbId = new Map<number, { seasonNumber: number; episodeCount: number }[]>();
  for (const row of rows) {
    if (row.tmdbKind !== "tv" || row.seasonNumber < 1) continue;
    const episodes = "seasonData" in row ? row.seasonData?.episodes : undefined;
    if (!episodes || episodes.length === 0) continue;
    const list = countsByTmdbId.get(row.tmdbId) ?? [];
    list.push({ seasonNumber: row.seasonNumber, episodeCount: episodes.length });
    countsByTmdbId.set(row.tmdbId, list);
  }
  for (const c of candidates) {
    if (c.state.title.type === "movie" || c.state.season.seasonNumber <= 1) continue;
    const all = countsByTmdbId.get(c.state.title.tmdbId);
    if (!all) continue;
    const prior = all
      .filter((p) => p.seasonNumber < c.state.season.seasonNumber)
      .sort((a, b) => a.seasonNumber - b.seasonNumber);
    if (prior.length > 0) {
      out.set(`${c.state.title.tmdbId}::${c.state.season.seasonNumber}`, prior);
    }
  }
  return out;
}

function buildCopiesFromDirectoryListing(
  candidate: CandidateSeason,
  videoFiles: readonly { id: string; name?: string; sizeBytes: number; episodeCode: string | null }[],
  nowIso: string,
  officialEpisodes?: readonly OfficialEpisodeTitle[],
  priorSeasons?: readonly { seasonNumber: number; episodeCount: number }[],
): EpisodeCopy[] {
  if (videoFiles.length === 0) return [];
  const { state, storage, existingCodes, pointerlessCodes } = candidate;

  if (state.title.type === "movie") {
    if (existingCodes.size > 0) return [];
    const featureCandidates = videoFiles.filter(
      (vf) => Boolean(vf.id) && Boolean(vf.name?.trim()) && !isExtraOrTrailerFileName(vf.name),
    );
    if (featureCandidates.length === 0) return [];
    const filtered = filterOutTinySamples(sortVideosDesc(featureCandidates));
    const primary = filtered[0];
    if (!primary?.id) return [];
    const movieQuality = serializeQualityEvidence(buildQualityEvidence({ originalName: primary.name ?? null }));
    return [
      {
        trackedSeasonId: state.season.id,
        episodeCode: "S01E01",
        storageId: storage.id,
        fileIds: [primary.id],
        sizeBytes: Number.isFinite(primary.sizeBytes) && primary.sizeBytes > 0 ? primary.sizeBytes : null,
        quality: movieQuality,
        runId: BACKFILL_RUN_ID,
        recordedAt: nowIso,
        fileStatus: "present",
        verifiedAt: nowIso,
      },
    ];
  }

  // TV / Anime: map video files into episode codes using the canonical season-directory parser,
  // restricted strictly to episodes marked `obtained` so stray/unverified files are never exposed.
  const obtainedCodes = new Set(
    state.episodes.filter((ep) => ep.obtained).map((ep) => ep.episodeCode),
  );
  const filesByCode = new Map<string, Array<{ id: string; name?: string; sizeBytes: number }>>();
  for (const vf of videoFiles) {
    if (!vf.id || !vf.name?.trim()) continue;
    // A trailer/sample/花絮 cut is never an episode — unless the season's official
    // episode list names it as one (variety 花絮特辑 are real TMDB episodes, e.g.
    // 现在就出发 S4 E47 = 第5期花絮特辑).
    const officialCode = varietyEpisodeCodeFromOfficialTitles(vf.name, state.season.seasonNumber, officialEpisodes);
    const code =
      officialCode ??
      (isExtraOrTrailerFileName(vf.name)
        ? null
        : inferSeasonFileEpisodeCode(
            vf.name,
            state.season.seasonNumber,
            vf.episodeCode,
            officialEpisodes,
            priorSeasons,
          ));
    if (!code) continue;
    if (!obtainedCodes.has(code)) continue;
    // A row that already HAS pointers is final; a pointer-less row is repairable, so
    // listing it again fills it in instead of silently keeping an unplayable episode.
    if (existingCodes.has(code) && !pointerlessCodes.has(code)) continue;
    let bucket = filesByCode.get(code);
    if (!bucket) {
      bucket = [];
      filesByCode.set(code, bucket);
    }
    bucket.push({ id: vf.id, ...(vf.name ? { name: vf.name } : {}), sizeBytes: vf.sizeBytes });
  }

  const out: EpisodeCopy[] = [];
  for (const [episodeCode, rawFiles] of filesByCode.entries()) {
    const filtered = filterOutTinySamples(sortVideosDesc(rawFiles));
    const dedupIds: string[] = [];
    const seen = new Set<string>();
    let totalSize = 0;
    let epQuality: string | null = null;
    for (const f of filtered) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      dedupIds.push(f.id);
      if (!epQuality && f.name) {
        epQuality = serializeQualityEvidence(buildQualityEvidence({ originalName: f.name }));
      }
      if (Number.isFinite(f.sizeBytes) && f.sizeBytes > 0) {
        totalSize += f.sizeBytes;
      }
    }
    if (dedupIds.length === 0) continue;
    out.push({
      trackedSeasonId: state.season.id,
      episodeCode,
      storageId: storage.id,
      fileIds: dedupIds,
      sizeBytes: totalSize > 0 ? totalSize : null,
      quality: epQuality,
      runId: BACKFILL_RUN_ID,
      recordedAt: nowIso,
      fileStatus: "present",
      verifiedAt: nowIso,
    });
  }
  return out;
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Backfill `episode_copies` for legacy tracked seasons by listing each season's
 *  existing `storageDirectoryId` across active connected drives. */
export async function backfillVirtualEmbyCopies(input: {
  repository: WorkflowRepository;
  accountId: string;
  createExecutor: (storage: ConnectedStorage) => StorageExecutor;
  now?: () => Date;
  perDriveDelayMs?: number;
  onProgress?: (progress: VirtualEmbyBackfillProgress) => void;
  signal?: AbortSignal;
}): Promise<VirtualEmbyBackfillResult> {
  const startedMs = Date.now();
  const nowFn = input.now ?? (() => new Date());
  const perDriveDelayMs = input.perDriveDelayMs ?? DEFAULT_PER_DRIVE_DELAY_MS;
  const candidates = await loadCandidateSeasons(input.repository, input.accountId);
  const officialBySeason = await loadOfficialEpisodesBySeason(input.repository, candidates);
  const priorBySeason = await loadPriorSeasonCountsBySeason(input.repository, candidates);

  const progress: VirtualEmbyBackfillProgress = {
    totalSeasons: candidates.length,
    scannedSeasons: 0,
    indexedSeasons: 0,
    indexedEpisodes: 0,
    skippedEmptySeasons: 0,
    failedSeasons: 0,
    errors: [],
  };
  const emitProgress = () => {
    input.onProgress?.({ ...progress, errors: [...progress.errors] });
  };
  emitProgress();

  if (candidates.length === 0) {
    return { ...progress, cancelled: Boolean(input.signal?.aborted), durationMs: Date.now() - startedMs };
  }

  let cancelled = false;
  // Group candidates by storageId so different drives scan in parallel while each
  // single drive lists directories strictly one by one.
  const byDrive = new Map<string, { storage: ConnectedStorage; items: CandidateSeason[] }>();
  for (const c of candidates) {
    let group = byDrive.get(c.storage.id);
    if (!group) {
      group = { storage: c.storage, items: [] };
      byDrive.set(c.storage.id, group);
    }
    group.items.push(c);
  }

  await Promise.all(
    [...byDrive.values()].map(async ({ storage, items }) => {
      const recordCancelledRemainder = (startIndex: number) => {
        cancelled = true;
        const remaining = items.length - startIndex;
        if (remaining > 0) {
          progress.failedSeasons += remaining;
          progress.scannedSeasons += remaining;
          progress.errors.push(
            `${storage.label || storage.provider}: 索引已取消，剩余 ${remaining} 个目录未处理`,
          );
          emitProgress();
        }
      };

      if (input.signal?.aborted) {
        recordCancelledRemainder(0);
        return;
      }

      let executor: StorageExecutor;
      try {
        executor = input.createExecutor(storage);
      } catch (error) {
        const msg = `${storage.label || storage.provider}: 无法初始化网盘客户端 (${error instanceof Error ? error.message : String(error)})`;
        progress.errors.push(msg);
        progress.failedSeasons += items.length;
        progress.scannedSeasons += items.length;
        emitProgress();
        return;
      }

      for (let i = 0; i < items.length; i += 1) {
        if (input.signal?.aborted) {
          recordCancelledRemainder(i);
          break;
        }
        const candidate = items[i]!;
        if (i > 0 && perDriveDelayMs > 0) {
          await delayWithAbort(perDriveDelayMs, input.signal);
          if (input.signal?.aborted) {
            recordCancelledRemainder(i);
            break;
          }
        }
        try {
          const videoFiles = await executor.listVideoFiles(candidate.state.season.storageDirectoryId);
          const nowIso = nowFn().toISOString();
          const newCopies = buildCopiesFromDirectoryListing(
            candidate,
            videoFiles,
            nowIso,
            officialBySeason.get(`${candidate.state.title.tmdbId}::${candidate.state.season.seasonNumber}`),
            priorBySeason.get(`${candidate.state.title.tmdbId}::${candidate.state.season.seasonNumber}`),
          );
          if (newCopies.length > 0) {
            // Two disjoint repairs: rows that did not exist yet are inserted; rows that
            // existed but had no file pointers (a truncated listing wrote them that way)
            // get their pointers filled in. Neither path can touch a tombstone or a row
            // that already has pointers.
            const inserted = await input.repository.insertEpisodeCopiesIfAbsent(newCopies);
            const filled = input.repository.fillEpisodeCopyFileIds
              ? await input.repository.fillEpisodeCopyFileIds(newCopies)
              : 0;
            const repaired = inserted + filled;
            if (repaired > 0) {
              progress.indexedSeasons += 1;
              progress.indexedEpisodes += repaired;
            }
            // If both counts are 0 on a non-empty listing, another concurrent writer already
            // persisted those rows — do NOT misclassify as an empty directory.
          } else {
            progress.skippedEmptySeasons += 1;
          }
          progress.scannedSeasons += 1;
          emitProgress();
        } catch (error) {
          if (isBrandStorageAuthError(error)) {
            const remaining = items.length - i;
            progress.errors.push(
              `${storage.label || storage.provider}: 登录凭证已失效，已跳过剩余 ${remaining} 个目录`,
            );
            progress.failedSeasons += remaining;
            progress.scannedSeasons += remaining;
            emitProgress();
            break;
          }
          progress.failedSeasons += 1;
          progress.scannedSeasons += 1;
          if (progress.errors.length < 10) {
            progress.errors.push(
              `${candidate.state.title.title} (${storage.provider}): ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          emitProgress();
        }
      }
    }),
  );

  return {
    ...progress,
    cancelled,
    errors: [...progress.errors],
    durationMs: Date.now() - startedMs,
  };
}
