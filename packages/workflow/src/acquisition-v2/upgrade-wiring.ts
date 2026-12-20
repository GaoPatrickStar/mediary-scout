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
  /** 容器级媒体探测（可选；镜像里没有 ffprobe，缺省时走文件名/外挂字幕/原生对白证据）。 */
  probeMedia?: (input: {
    fileId: string;
    name: string;
  }) => Promise<{ audioTracks?: number; chineseAudio?: boolean; chineseSubtitle?: boolean } | null>;
  /** 该作品是否原生中文对白（TMDB origin_country 含 CN）：国产片免中字门槛。 */
  nativeChineseAudio?: boolean;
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
    verifyMedia: async ({ fileId, name, episodeCode }) => {
      // 1) 容器探测（若调用方提供）。
      let probed: { audioTracks?: number; chineseAudio?: boolean; chineseSubtitle?: boolean } | null = null;
      if (input.probeMedia) {
        try {
          probed = await input.probeMedia({ fileId, name });
        } catch {
          probed = null;
        }
      }
      const evidenceFrom: string[] = [];
      const lower = name.toLowerCase();
      // 2) 文件名证据：音轨编码 / 中文标记。
      const hasAudioCodec = /(aac|ac3|eac3|dts|flac|truehd|ddp|opus|mp3)/.test(lower);
      const chineseMarker = /(中字|中英|双语|国语|简繁|chs|cht|\bgb\b|\bbig5\b)/.test(lower);
      if (hasAudioCodec) evidenceFrom.push("filename_audio_codec");
      if (chineseMarker) evidenceFrom.push("filename_chinese_marker");
      if (input.nativeChineseAudio) evidenceFrom.push("origin_cn_native_audio");
      // 3) 同目录外挂字幕（中文字幕文件名）。
      let externalChineseSub = false;
      try {
        const tree = await primaryExecutor.listTree({ directoryId: seasonDirId, maxDepth: 1 });
        externalChineseSub = tree.some((file) => {
          const path = file.path ?? "";
          if (!/\.(srt|ass|ssa|sub|vtt)$/i.test(path)) return false;
          if (!fileMatchesEpisode(path.split("/").pop() ?? path, episodeCode, input.season.seasonNumber)) return false;
          return /(中|chs|cht|zh|简|繁)/i.test(path);
        });
      } catch {
        externalChineseSub = false;
      }
      if (externalChineseSub) evidenceFrom.push("external_chinese_subtitle");
      if (probed) evidenceFrom.push("container_probe");
      return {
        ok: true,
        reason: "media_verified",
        ...(probed?.audioTracks === undefined ? {} : { audioTracks: probed.audioTracks }),
        chineseAudio: probed?.chineseAudio ?? (chineseMarker || input.nativeChineseAudio === true),
        chineseSubtitle: probed?.chineseSubtitle ?? (chineseMarker || externalChineseSub),
        evidenceFrom,
      };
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
    nativeChineseAudio: input.nativeChineseAudio ?? false,
  });
  return { executed, auditEvents };
}
