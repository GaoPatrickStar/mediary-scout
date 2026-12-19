/**
 * CN-02 v1.2 — production wiring for the primary-drive return (the "接线" layer).
 *
 * Reads backfill provenance from persisted workflow_runs audit events (no schema change),
 * builds the season ReturnPlan from this run's snapshots, and — ONLY when the grayscale
 * recycle switch is ON — executes it through the port-driven executor.
 *
 * With the switch OFF (the default) this is READ-ONLY: it plans and emits a redacted
 * `drive_return_plan` audit event, performs NO transfer and NO recycle.
 */

import type { AuditEvent, EpisodeCopy, ResourceSnapshot, TrackedSeason } from "../domain.js";
import type { AcquisitionDriveContext, StorageExecutor } from "../ports.js";
import type { WorkflowRepository } from "../repository.js";
import {
  buildQualityEvidence,
  serializeQualityEvidence,
} from "../media-quality.js";
import { episodeCodeFromFileName, seasonEpisodeCodeFromFileName } from "../episode-code.js";
import {
  DRIVE_RETURN_RESULT_AUDIT_TYPE,
  collectBackfillProvenance,
  collectExistingReturnItems,
  planSeasonDriveReturn,
  type ReturnItem,
  type SeasonReturnPlan,
} from "./drive-return.js";
import { executeSeasonDriveReturn, type DriveReturnPorts } from "./drive-return-executor.js";
import { candidateCoversCode, normalizeCandidateDriveBrand } from "./quality-selection.js";
import { brandOfUrl } from "./resource-link.js";

export const DRIVE_RETURN_PLAN_AUDIT_TYPE = "drive_return_plan";

/** Runtime recycle switch (grayscale). OFF unless the operator explicitly sets the env
 *  var — turning it on is a separate user authorization, not a code change. */
export function driveReturnRecycleEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env["MEDIARY_SCOUT_DRIVE_RETURN_RECYCLE"] === "1";
}

/** Default playback probe: a Range request for the first bytes of the landed file.
 *  OK only when the drive answers 200/206 with readable bytes. */
export async function rangeProbePlayable(input: {
  url: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ playable: boolean; reason?: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(input.url, {
      method: "GET",
      headers: { Range: "bytes=0-1023" },
      signal: AbortSignal.timeout(input.timeoutMs ?? 5_000),
    });
    if (response.status !== 200 && response.status !== 206) {
      return { playable: false, reason: `http_${response.status}` };
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength <= 0) return { playable: false, reason: "empty_body" };
    return { playable: true };
  } catch (error) {
    return { playable: false, reason: `probe_error:${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Locate a drive's `Season NN` directory for this title: category → show `{tmdb-N}` → season. */
export async function findSeasonDirectoryOnDrive(input: {
  executor: StorageExecutor;
  drive: AcquisitionDriveContext;
  tmdbId: number;
  seasonNumber: number;
}): Promise<string | null> {
  const seasonName = `Season ${String(input.seasonNumber).padStart(2, "0")}`;
  const marker = `{tmdb-${input.tmdbId}}`;
  const parents = [input.drive.parents.tv, input.drive.parents.anime].filter(Boolean);
  for (const parentId of parents) {
    let shows: Array<{ id: string; name: string }>;
    try {
      shows = await input.executor.listChildDirectories(parentId);
    } catch {
      continue;
    }
    const show = shows.find((child) => child.name.includes(marker));
    if (!show) continue;
    try {
      const children = await input.executor.listChildDirectories(show.id);
      const season = children.find((child) => child.name === seasonName);
      if (season) return season.id;
    } catch {
      continue;
    }
  }
  return null;
}

export interface SeasonDriveReturnWiringInput {
  accountId: string;
  season: TrackedSeason;
  runId: string;
  now: () => string;
  /** Primary drive = first drive in drive_order (see provenancePrimaryStorageId). */
  primaryStorageId: string | null;
  drives?: readonly AcquisitionDriveContext[];
  repository: WorkflowRepository;
  resourceSnapshots?: readonly ResourceSnapshot[];
  /** Grayscale recycle switch — defaults OFF (plan only, no transfer, no recycle). */
  recycleEnabled?: boolean;
  /** Playback probe for the landed primary file (Range request). Absent → cannot verify. */
  probePlayable?: (input: { url: string }) => Promise<{ playable: boolean; reason?: string }>;
  /** Resolve a drive's season directory (needed to recycle exact secondary files). */
  resolveSeasonDirectoryId?: (storageId: string) => Promise<string | null> | string | null;
  /** Episodes that must never be touched (manual pins / kept replacements). "unknown" =
   *  the protection list could not be read → the whole return is skipped (fail-closed). */
  protectedEpisodes?: readonly string[] | "unknown";
  /** A user-requested replacement run is in progress → the planner skips everything. */
  replaceInProgress?: boolean;
  /** Called after a recycle is reconciled (e.g. refresh the playback cache). */
  onReconciled?: (item: ReturnItem) => Promise<void> | void;
}

export interface SeasonDriveReturnWiringResult {
  plan: SeasonReturnPlan;
  items: ReturnItem[];
  auditEvents: AuditEvent[];
}

function candidateBrandOf(candidate: ResourceSnapshot["candidates"][number]): string | null {
  const url = String(candidate.providerPayload?.["url"] ?? "");
  const brand = candidate.type && candidate.type !== "manual" ? candidate.type : url ? brandOfUrl(url) : null;
  return brand ? normalizeCandidateDriveBrand(brand) : null;
}

function episodeFileMatches(name: string, code: string, seasonNumber: number): boolean {
  const direct = episodeCodeFromFileName(name);
  if (direct && direct.toUpperCase() === code.toUpperCase()) return true;
  const scoped = seasonEpisodeCodeFromFileName(name, seasonNumber);
  return scoped !== null && scoped.toUpperCase() === code.toUpperCase();
}

function redactedItem(item: ReturnItem): Record<string, unknown> {
  return { episodeCode: item.episodeCode, phase: item.phase, reason: item.reason };
}

export async function runSeasonDriveReturnWiring(
  input: SeasonDriveReturnWiringInput,
): Promise<SeasonDriveReturnWiringResult> {
  const empty: SeasonDriveReturnWiringResult = {
    plan: { items: [], extraTransfersUsed: 0, skipped: [] },
    items: [],
    auditEvents: [],
  };
  const primaryStorageId = input.primaryStorageId;
  if (!primaryStorageId) return empty;
  // Fail-closed: without provenance storage or copy listing we can prove nothing.
  if (!input.repository.listSeasonRunAuditEvents || !input.repository.listEpisodeCopies) return empty;
  // Protection list unreadable → never touch anything (fail-closed).
  if (input.protectedEpisodes === "unknown") return empty;
  const runs = await input.repository.listSeasonRunAuditEvents(input.season.id);
  const provenance = collectBackfillProvenance(runs);
  if (provenance.length === 0) return empty;
  // Crash re-entry: rebuild unfinished ReturnItems from the persisted result events.
  const existingItems = collectExistingReturnItems(runs, input.season.id);

  const copies = await input.repository.listEpisodeCopies(input.season.id);
  const needCodes = [...new Set(provenance.map((p) => p.episodeCode))];
  const primaryCtx = input.drives?.find((d) => d.storageId === primaryStorageId);
  const primaryBrand = primaryCtx ? normalizeCandidateDriveBrand(primaryCtx.provider) : null;

  // Primary-drive candidates recalled THIS run (title only → quality is deferred to the
  // real landed file name by the executor).
  const primaryCandidates: Array<{
    candidateId: string;
    storageId: string;
    covers: string[];
    quality?: string | null;
    available: boolean;
  }> = [];
  const candidateById = new Map<string, ResourceSnapshot["candidates"][number]>();
  for (const snapshot of input.resourceSnapshots ?? []) {
    for (const candidate of snapshot.candidates) {
      if (primaryBrand && candidateBrandOf(candidate) !== primaryBrand) continue;
      const covers = needCodes.filter((code) => candidateCoversCode(candidate.title, code, needCodes));
      if (covers.length === 0) continue;
      if (!candidateById.has(candidate.id)) {
        candidateById.set(candidate.id, candidate);
        primaryCandidates.push({
          candidateId: candidate.id,
          storageId: primaryStorageId,
          covers,
          quality: null,
          available: true,
        });
      }
    }
  }

  const plan = planSeasonDriveReturn({
    accountId: input.accountId,
    seasonId: input.season.id,
    primaryStorageId,
    now: input.now(),
    provenance,
    copies: copies.map((c: EpisodeCopy) => ({
      episodeCode: c.episodeCode,
      storageId: c.storageId,
      fileIds: c.fileIds,
      quality: c.quality,
      ...(c.fileStatus === undefined ? {} : { fileStatus: c.fileStatus }),
    })),
    primaryCandidates,
    existingItems,
    ...(input.protectedEpisodes === undefined ? {} : { protectedEpisodes: input.protectedEpisodes }),
    ...(input.replaceInProgress === undefined ? {} : { replaceInProgress: input.replaceInProgress }),
  });

  // No planned items → stay silent (no per-patrol audit noise).
  if (plan.items.length === 0) return { plan, items: [], auditEvents: [] };

  const auditEvents: AuditEvent[] = [
    {
      type: DRIVE_RETURN_PLAN_AUDIT_TYPE,
      message: `主盘回归计划：${plan.items.length} 集待回归（额外转存 ${plan.extraTransfersUsed} 次）`,
      data: {
        seasonId: input.season.id,
        primaryStorageId,
        extraTransfersUsed: plan.extraTransfersUsed,
        items: plan.items.map(redactedItem),
        skipped: plan.skipped,
      },
    },
  ];
  // Grayscale switch OFF → plan only (read-only). No transfer, no recycle.
  if (input.recycleEnabled !== true) {
    return { plan, items: plan.items, auditEvents };
  }

  const primaryExecutor: StorageExecutor | undefined = primaryCtx?.storage;
  if (!primaryExecutor) return { plan, items: plan.items, auditEvents };

  const seasonDirId = input.season.storageDirectoryId;
  let stagingDirId: string | null = null;
  const ensureStaging = async (): Promise<string | null> => {
    if (stagingDirId) return stagingDirId;
    try {
      stagingDirId = await primaryExecutor.createDirectory({
        name: `_drive_return_${input.runId}`,
        parentId: seasonDirId,
      });
      return stagingDirId;
    } catch {
      return null;
    }
  };

  const ports: DriveReturnPorts = {
    findStagedFile: async ({ item }) => {
      if (!stagingDirId) return null;
      const files = await primaryExecutor.listVideoFiles(stagingDirId);
      const hit = files.find((f) => episodeFileMatches(f.name ?? "", item.episodeCode, input.season.seasonNumber));
      if (!hit) return null;
      return { fileId: hit.id, quality: serializeQualityEvidence(buildQualityEvidence({ originalName: hit.name ?? null })) };
    },
    transferOnPrimary: async ({ item }) => {
      const candidate = item.primaryCandidateId ? candidateById.get(item.primaryCandidateId) : undefined;
      const dir = await ensureStaging();
      if (!candidate || !dir) return { ok: false, fileIds: [], reason: "primary_candidate_unavailable" };
      const attempt = await primaryExecutor.transfer({
        workflowRunId: `${input.runId}_return`,
        directoryId: dir,
        candidate,
      });
      const files = await primaryExecutor.listVideoFiles(dir);
      const fileIds = files.map((f) => f.id);
      if (attempt.status !== "succeeded" && fileIds.length === 0) {
        return { ok: false, fileIds: [], reason: attempt.providerMessage ?? "primary_transfer_failed" };
      }
      return { ok: true, fileIds };
    },
    landToSeason: async ({ item, fileId }) => {
      try {
        const moved = await primaryExecutor.moveFiles({ fileIds: [fileId], targetDirectoryId: seasonDirId });
        const toFileId = moved.moved[0];
        return toFileId ? { moved: true, toFileId } : { moved: false, reason: "move_failed" };
      } catch {
        return { moved: false, reason: "move_failed" };
      }
    },
    persistPrimaryCopy: async ({ item, toFileId }) => {
      try {
        const files = await primaryExecutor.listVideoFiles(seasonDirId);
        const hit = files.find((f) => f.id === toFileId);
        if (!hit) return { persisted: false, reason: "primary_file_not_listed" };
        const quality = serializeQualityEvidence(buildQualityEvidence({ originalName: hit.name ?? null }));
        await input.repository.upsertEpisodeCopies?.([
          {
            trackedSeasonId: input.season.id,
            episodeCode: item.episodeCode,
            storageId: item.toStorageId,
            fileIds: [toFileId],
            sizeBytes: hit.sizeBytes ?? null,
            quality,
            runId: input.runId,
            recordedAt: input.now(),
          },
        ]);
        return { persisted: true };
      } catch {
        return { persisted: false, reason: "persist_failed" };
      }
    },
    primaryCopyQuality: async ({ toFileId }) => {
      try {
        const files = await primaryExecutor.listVideoFiles(seasonDirId);
        const hit = files.find((f) => f.id === toFileId);
        return hit ? serializeQualityEvidence(buildQualityEvidence({ originalName: hit.name ?? null })) : null;
      } catch {
        return null;
      }
    },
    secondaryCopyQuality: async ({ item }) => {
      const copies = await input.repository.listEpisodeCopies!(input.season.id);
      const row = copies.find(
        (c) => c.episodeCode === item.episodeCode && c.storageId === item.fromStorageId,
      );
      return row?.quality ?? null;
    },
    verifyPlayable: async ({ toFileId }) => {
      if (!input.probePlayable) return { playable: false, reason: "no_playback_probe" };
      if (typeof primaryExecutor.getDownloadUrl !== "function") {
        return { playable: false, reason: "no_download_url" };
      }
      try {
        const link = await primaryExecutor.getDownloadUrl({ fileId: toFileId });
        const url = (link as { url?: string }).url;
        if (!url) return { playable: false, reason: "no_download_url" };
        return await input.probePlayable({ url });
      } catch {
        return { playable: false, reason: "download_url_failed" };
      }
    },
    recycleSecondary: async ({ item, fromFileId }) => {
      const secondaryCtx = input.drives?.find((d) => d.storageId === item.fromStorageId);
      if (!secondaryCtx) return { recycled: false, reason: "secondary_drive_unavailable" };
      if (!input.resolveSeasonDirectoryId) return { recycled: false, reason: "season_dir_unknown" };
      const dir = await input.resolveSeasonDirectoryId(item.fromStorageId);
      if (!dir) return { recycled: false, reason: "season_dir_unknown" };
      try {
        const deleted = await secondaryCtx.storage.deleteFiles({ directoryId: dir, fileIds: [fromFileId] });
        return deleted.deleted.includes(fromFileId)
          ? { recycled: true }
          : { recycled: false, reason: "recycle_not_confirmed" };
      } catch {
        return { recycled: false, reason: "recycle_failed" };
      }
    },
    reconcile: async ({ item }) => {
      // The recycled secondary files are gone: tombstone their episode_copies rows so
      // Virtual Emby / the cross-drive union stop serving them (CN-02).
      if (!input.repository.markEpisodeCopyFileMissing) return { reconciled: false, reason: "reconcile_unavailable" };
      try {
        for (const fromFileId of item.fromFileIds) {
          await input.repository.markEpisodeCopyFileMissing({
            trackedSeasonId: input.season.id,
            episodeCode: item.episodeCode,
            storageId: item.fromStorageId,
            fileId: fromFileId,
            verifiedAt: input.now(),
          });
        }
        await input.onReconciled?.(item);
        return { reconciled: true };
      } catch {
        return { reconciled: false, reason: "reconcile_failed" };
      }
    },
    saveCheckpoint: async (item) => {
      auditEvents.push({
        type: DRIVE_RETURN_RESULT_AUDIT_TYPE,
        message: `主盘回归 ${item.episodeCode} → ${item.phase}（${item.reason}）`,
        data: {
          seasonId: input.season.id,
          accountId: item.accountId,
          episodeCode: item.episodeCode,
          originRunId: item.originRunId,
          fromStorageId: item.fromStorageId,
          fromFileIds: [...item.fromFileIds],
          toStorageId: item.toStorageId,
          toFileIds: [...item.toFileIds],
          phase: item.phase,
          reason: item.reason,
          updatedAt: item.updatedAt,
          ...(item.primaryCandidateId === undefined ? {} : { primaryCandidateId: item.primaryCandidateId }),
        },
      });
    },
    now: input.now,
    recycleEnabled: true,
  };

  const result = await executeSeasonDriveReturn(plan, ports);
  // Best-effort cleanup of the return staging directory.
  if (stagingDirId) {
    try {
      await primaryExecutor.removeDirectory(stagingDirId);
    } catch {
      // Leftover staging is harmless (read-only files); the next run's janitor cleans it.
    }
  }
  return { plan, items: result.items, auditEvents };
}
