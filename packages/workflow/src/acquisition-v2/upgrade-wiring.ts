/**
 * CN-03 v1.3 — 生产接线：把本轮 `upgrade_decision`(allow_upgrade) 落成真实主盘升级。
 *
 * 开关：`primaryUpgradeEnabled()`（`MEDIARY_SCOUT_PRIMARY_UPGRADE=0` 关闭 → 回退原巡检，
 * 只留审计）。逐集失败隔离；每季每轮最多 1 次额外转存（复用 CN-02 预算常量）。
 */

import type { AuditEvent, EpisodeCopy, ResourceSnapshot, TrackedSeason } from "../domain.js";
import type { AcquisitionDriveContext, StorageExecutor } from "../ports.js";
import type { WorkflowRepository } from "../repository.js";
import { buildQualityEvidence, serializeQualityEvidence } from "../media-quality.js";
import { episodeCodeFromFileName, seasonEpisodeCodeFromFileName } from "../episode-code.js";
import {
  UPGRADE_RESULT_AUDIT_TYPE,
  executePrimaryUpgrades,
  upgradeDecisionsFromAudit,
  type UpgradeExecutionPorts,
  type UpgradeExecutionResult,
} from "./upgrade-executor.js";

export interface SeasonPrimaryUpgradeWiringInput {
  season: TrackedSeason;
  runId: string;
  now: () => string;
  primaryStorageId: string | null;
  drives?: readonly AcquisitionDriveContext[];
  repository: WorkflowRepository;
  resourceSnapshots?: readonly ResourceSnapshot[];
  /** 本轮的审计事件（含 `upgrade_decision`）。 */
  runAuditEvents?: readonly AuditEvent[];
  probePlayable?: (input: { url: string }) => Promise<{ playable: boolean; reason?: string }>;
  protectedEpisodes?: readonly string[] | "unknown";
}

export interface SeasonPrimaryUpgradeWiringResult {
  executed: UpgradeExecutionResult;
  auditEvents: AuditEvent[];
}

function fileMatchesEpisode(name: string, code: string, seasonNumber: number): boolean {
  const direct = episodeCodeFromFileName(name);
  if (direct && direct.toUpperCase() === code.toUpperCase()) return true;
  const scoped = seasonEpisodeCodeFromFileName(name, seasonNumber);
  return scoped !== null && scoped.toUpperCase() === code.toUpperCase();
}

export async function runSeasonPrimaryUpgradeWiring(
  input: SeasonPrimaryUpgradeWiringInput,
): Promise<SeasonPrimaryUpgradeWiringResult> {
  const empty: SeasonPrimaryUpgradeWiringResult = {
    executed: { items: [], transfersUsed: 0 },
    auditEvents: [],
  };
  const primaryStorageId = input.primaryStorageId;
  if (!primaryStorageId) return empty;
  // Fail-closed：保护列表读不出来时不动任何东西（手动换源/保留的集）。
  if (input.protectedEpisodes === "unknown") return empty;
  const protectedSet = new Set(input.protectedEpisodes ?? []);
  const decisions = upgradeDecisionsFromAudit(input.runAuditEvents ?? []).filter(
    (d) => d.verdict === "allow_upgrade" && d.candidateRef !== null && !protectedSet.has(d.episodeCode),
  );
  if (decisions.length === 0) return empty;
  const primaryCtx = input.drives?.find((d) => d.storageId === primaryStorageId);
  const primaryExecutor: StorageExecutor | undefined = primaryCtx?.storage;
  if (!primaryExecutor) return empty;
  if (!input.repository.upsertEpisodeCopies || !input.repository.listEpisodeCopies) return empty;

  const candidateById = new Map<string, ResourceSnapshot["candidates"][number]>();
  for (const snapshot of input.resourceSnapshots ?? []) {
    for (const candidate of snapshot.candidates) {
      if (!candidateById.has(candidate.id)) candidateById.set(candidate.id, candidate);
    }
  }
  const seasonDirId = input.season.storageDirectoryId;
  let stagingDirId: string | null = null;
  const ensureStaging = async (): Promise<string | null> => {
    if (stagingDirId) return stagingDirId;
    try {
      stagingDirId = await primaryExecutor.createDirectory({
        name: `_upgrade_${input.runId}`,
        parentId: seasonDirId,
      });
      return stagingDirId;
    } catch {
      return null;
    }
  };

  const auditEvents: AuditEvent[] = [];
  const ports: UpgradeExecutionPorts = {
    existingCopies: async (episodeCode) => {
      const copies = await input.repository.listEpisodeCopies!(input.season.id);
      return copies
        .filter((c: EpisodeCopy) => c.episodeCode === episodeCode)
        .map((c: EpisodeCopy) => ({
          storageId: c.storageId,
          quality: c.quality,
          fileStatus: c.fileStatus ?? "present",
        }));
    },
    transferToStaging: async ({ candidateRef }) => {
      const candidate = candidateById.get(candidateRef);
      const dir = await ensureStaging();
      if (!candidate || !dir) return { ok: false, reason: "candidate_or_staging_unavailable" };
      try {
        const attempt = await primaryExecutor.transfer({
          workflowRunId: `${input.runId}_upgrade`,
          directoryId: dir,
          candidate,
        });
        return attempt.status === "succeeded"
          ? { ok: true }
          : { ok: false, reason: attempt.providerMessage ?? "transfer_failed" };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    findLandedFile: async ({ episodeCode }) => {
      if (!stagingDirId) return null;
      try {
        const files = await primaryExecutor.listVideoFiles(stagingDirId);
        const hit = files.find((f) => fileMatchesEpisode(f.name ?? "", episodeCode, input.season.seasonNumber));
        if (!hit) return null;
        return { fileId: hit.id, name: hit.name ?? "", sizeBytes: hit.sizeBytes ?? null };
      } catch {
        return null;
      }
    },
    landToSeason: async ({ fileId }) => {
      try {
        const moved = await primaryExecutor.moveFiles({ fileIds: [fileId], targetDirectoryId: seasonDirId });
        const toFileId = moved.moved[0];
        return toFileId ? { moved: true, toFileId } : { moved: false, reason: "move_failed" };
      } catch {
        return { moved: false, reason: "move_failed" };
      }
    },
    verifyPlayable: async ({ fileId }) => {
      if (!input.probePlayable) return { playable: false, reason: "no_playback_probe" };
      if (typeof primaryExecutor.getDownloadUrl !== "function") {
        return { playable: false, reason: "no_download_url" };
      }
      try {
        const link = await primaryExecutor.getDownloadUrl({ fileId });
        const url = (link as { url?: string }).url;
        if (!url) return { playable: false, reason: "no_download_url" };
        return await input.probePlayable({ url });
      } catch {
        return { playable: false, reason: "download_url_failed" };
      }
    },
    persistUpgrade: async ({ episodeCode, fileId, sizeBytes, quality }) => {
      try {
        // 旧副本保留在盘上（不删档）；这里只是把该主盘记录的指针换成新文件。
        await input.repository.upsertEpisodeCopies!([
          {
            trackedSeasonId: input.season.id,
            episodeCode,
            storageId: primaryStorageId,
            fileIds: [fileId],
            sizeBytes,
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
    cleanupStaging: async () => {
      if (!stagingDirId) return;
      try {
        await primaryExecutor.removeDirectory(stagingDirId);
      } catch {
        // 残留无害（只读文件），下次巡检清理。
      }
      stagingDirId = null;
    },
    saveCheckpoint: async (record) => {
      auditEvents.push({
        type: UPGRADE_RESULT_AUDIT_TYPE,
        message: `主盘升级 ${record.episodeCode} → ${record.phase}（${record.reason}）`,
        data: {
          seasonId: input.season.id,
          episodeCode: record.episodeCode,
          phase: record.phase,
          reason: record.reason,
          candidateRef: record.candidateRef ?? null,
          toFileId: record.toFileId ?? null,
          updatedAt: input.now(),
        },
      });
    },
    now: input.now,
  };

  const executed = await executePrimaryUpgrades({
    decisions,
    primaryStorageId,
    ports,
  });
  return { executed, auditEvents };
}
