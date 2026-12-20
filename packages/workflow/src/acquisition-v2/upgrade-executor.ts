/**
 * CN-03 v1.3 — 主盘画质升级的**执行端**（用户授权「开启实际升级」后落地）。
 *
 * 只处理 `upgrade_decision` 里 verdict=allow_upgrade 的单集：这些单集已经过
 *  - 本轮快照的候选收敛（主盘品牌 only）
 *  - 只读预览闸门（完整清单 + 目标集正片 + 文件名可信分辨率）
 *  - 画质比较（严格优于主盘已有最佳、不低于副盘可信最佳）
 *
 * 这里做的事（不依赖提示词，执行层再验一遍）：
 *  1. 预算：每季每轮最多 1 次额外转存（复用 CN-02 `MAX_EXTRA_PRIMARY_TRANSFERS_PER_SEASON`）。
 *  2. 转存到主盘赛季目录的下 `_upgrade_<runId>` 暂存目录 → 找到目标集文件 → 移入赛季目录。
 *  3. 落盘后再验：真实文件名画质必须严格优于主盘已有最佳、且不低于副盘可信最佳；否则不落库。
 *  4. 可播探测（Range 200/206 + 有字节）；探测失败保留原映射（不落库）。
 *  5. 通过后写 episode_copies（指向新文件）；**旧文件不删**（保留作备用），
 *     手动换源/保护集不在候选里（由保护列表保证）。
 *  6. 全程 checkpoint（`upgrade_result` 审计事件），重入按 (季/集/主盘/来源版本) 幂等：
 *     主盘已是最佳 → skip，不再转。
 */

import type { AuditEvent } from "../domain.js";
import { compareReliableQuality, reliableQualityTier, serializeQualityEvidence, buildQualityEvidence } from "../media-quality.js";
import { MAX_EXTRA_PRIMARY_TRANSFERS_PER_SEASON } from "./drive-return.js";
import type { ExistingCopyView } from "./upgrade-shortlist.js";

export const UPGRADE_RESULT_AUDIT_TYPE = "upgrade_result";

/**
 * 实际升级开关。用户已授权「开启实际升级」→ 默认开启（无需改代码重启）；
 * 需要立刻回退原巡检行为时设 `MEDIARY_SCOUT_PRIMARY_UPGRADE=0`。
 */
export function primaryUpgradeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env["MEDIARY_SCOUT_PRIMARY_UPGRADE"] !== "0";
}

/** `upgrade_decision` 审计事件里的一条决策（run-tv-v2 / workflow-v2 产出）。 */
export interface UpgradeDecisionAudit {
  episodeCode: string;
  verdict: string;
  reason: string;
  candidateRef: string | null;
  shareKey: string | null;
}

export interface UpgradeExecutionPorts {
  /** 当前库里该集的既有副本（主盘 + 其它盘）。 */
  existingCopies: (episodeCode: string) => Promise<readonly ExistingCopyView[]>;
  /** 把候选转存到主盘的暂存目录；ok=false 时 fileIds 可为空。 */
  transferToStaging: (input: { episodeCode: string; candidateRef: string }) => Promise<{
    ok: boolean;
    reason?: string;
  }>;
  /** 暂存目录里找到的目标集文件（真实文件名 + 大小）。 */
  findLandedFile: (input: { episodeCode: string }) => Promise<{
    fileId: string;
    name: string;
    sizeBytes: number | null;
  } | null>;
  /** 把落盘文件移入赛季目录。 */
  landToSeason: (input: { episodeCode: string; fileId: string }) => Promise<{
    moved: boolean;
    toFileId?: string;
    reason?: string;
  }>;
  /** 可播探测（Range）。 */
  verifyPlayable: (input: { fileId: string }) => Promise<{ playable: boolean; reason?: string }>;
  /** 落库：episode_copies 指向新文件（旧文件保留在盘上）。 */
  persistUpgrade: (input: {
    episodeCode: string;
    fileId: string;
    sizeBytes: number | null;
    quality: string | null;
  }) => Promise<{ persisted: boolean; reason?: string }>;
  /** 暂存目录清理（尽力而为）。 */
  cleanupStaging: () => Promise<void>;
  saveCheckpoint: (record: {
    episodeCode: string;
    phase: string;
    reason: string;
    candidateRef?: string | null;
    toFileId?: string | null;
  }) => Promise<void>;
  now: () => string;
}

export interface UpgradeExecutionResult {
  items: Array<{
    episodeCode: string;
    phase: "done" | "skipped" | "failed";
    reason: string;
    candidateRef: string | null;
    toFileId: string | null;
  }>;
  transfersUsed: number;
}

/** 落盘文件画质是否满足「严格优于主盘已有最佳、不低于副盘可信最佳」。 */
export function landedQualityProvesUpgrade(input: {
  episodeCode: string;
  landedQuality: string | null;
  primaryStorageId: string;
  existingCopies: readonly ExistingCopyView[];
}): { ok: boolean; reason: string } {
  const landedTier = reliableQualityTier(input.landedQuality);
  if (!landedTier) return { ok: false, reason: "landed_quality_unreliable" };
  const active = input.existingCopies.filter((c) => c.fileStatus !== "missing_on_drive");
  const primaryCopies = active.filter((c) => c.storageId === input.primaryStorageId);
  const bestPrimary = primaryCopies
    .filter((c) => reliableQualityTier(c.quality))
    .reduce<ExistingCopyView | null>(
      (best, cur) => (best === null || compareReliableQuality(cur.quality, best.quality) < 0 ? cur : best),
      null,
    );
  if (bestPrimary) {
    const cmp = compareReliableQuality(input.landedQuality, bestPrimary.quality);
    if (cmp >= 0) return { ok: false, reason: "primary_already_at_least_as_good" };
  }
  const others = active.filter((c) => c.storageId !== input.primaryStorageId);
  const bestOther = others
    .filter((c) => reliableQualityTier(c.quality))
    .reduce<ExistingCopyView | null>(
      (best, cur) => (best === null || compareReliableQuality(cur.quality, best.quality) < 0 ? cur : best),
      null,
    );
  if (bestOther) {
    const cmp = compareReliableQuality(input.landedQuality, bestOther.quality);
    if (cmp > 0) return { ok: false, reason: "candidate_not_better_than_secondary_best" };
  }
  return { ok: true, reason: "landed_quality_verified" };
}

/**
 * 执行本轮 allow_upgrade 决策。每季每轮最多 1 次额外转存；逐集失败隔离（一集失败不影响其它集）。
 * 重入幂等：主盘已是最佳时 `landedQualityProvesUpgrade` 会拒绝，不会重复转存。
 */
export async function executePrimaryUpgrades(input: {
  decisions: readonly UpgradeDecisionAudit[];
  primaryStorageId: string;
  ports: UpgradeExecutionPorts;
  maxTransfers?: number;
}): Promise<UpgradeExecutionResult> {
  const limit = input.maxTransfers ?? MAX_EXTRA_PRIMARY_TRANSFERS_PER_SEASON;
  let transfersUsed = 0;
  const items: UpgradeExecutionResult["items"] = [];

  for (const decision of input.decisions) {
    if (decision.verdict !== "allow_upgrade" || !decision.candidateRef) continue;
    const base = {
      episodeCode: decision.episodeCode,
      candidateRef: decision.candidateRef,
      toFileId: null as string | null,
    };

    if (transfersUsed >= limit) {
      const reason = "budget_exhausted";
      items.push({ ...base, phase: "skipped", reason });
      await input.ports.saveCheckpoint({ episodeCode: decision.episodeCode, phase: "skipped", reason, candidateRef: decision.candidateRef });
      continue;
    }

    try {
      await input.ports.saveCheckpoint({
        episodeCode: decision.episodeCode,
        phase: "transfer",
        reason: "upgrade_decision_allowed",
        candidateRef: decision.candidateRef,
      });
      const transfer = await input.ports.transferToStaging({
        episodeCode: decision.episodeCode,
        candidateRef: decision.candidateRef,
      });
      transfersUsed += 1;
      if (!transfer.ok) {
        items.push({ ...base, phase: "failed", reason: transfer.reason ?? "transfer_failed" });
        await input.ports.saveCheckpoint({
          episodeCode: decision.episodeCode,
          phase: "failed",
          reason: transfer.reason ?? "transfer_failed",
          candidateRef: decision.candidateRef,
        });
        await input.ports.cleanupStaging();
        continue;
      }

      const landed = await input.ports.findLandedFile({ episodeCode: decision.episodeCode });
      if (!landed) {
        items.push({ ...base, phase: "failed", reason: "landed_file_not_found" });
        await input.ports.saveCheckpoint({
          episodeCode: decision.episodeCode,
          phase: "failed",
          reason: "landed_file_not_found",
          candidateRef: decision.candidateRef,
        });
        await input.ports.cleanupStaging();
        continue;
      }

      // 落盘后再验画质（不信任标题/预览时的估计）。
      const landedQuality = serializeQualityEvidence(buildQualityEvidence({ originalName: landed.name }));
      const existing = await input.ports.existingCopies(decision.episodeCode);
      const gate = landedQualityProvesUpgrade({
        episodeCode: decision.episodeCode,
        landedQuality,
        primaryStorageId: input.primaryStorageId,
        existingCopies: existing,
      });
      if (!gate.ok) {
        items.push({ ...base, phase: "failed", reason: gate.reason });
        await input.ports.saveCheckpoint({
          episodeCode: decision.episodeCode,
          phase: "failed",
          reason: gate.reason,
          candidateRef: decision.candidateRef,
        });
        await input.ports.cleanupStaging();
        continue;
      }

      const move = await input.ports.landToSeason({ episodeCode: decision.episodeCode, fileId: landed.fileId });
      if (!move.moved || !move.toFileId) {
        items.push({ ...base, phase: "failed", reason: move.reason ?? "move_failed" });
        await input.ports.saveCheckpoint({
          episodeCode: decision.episodeCode,
          phase: "failed",
          reason: move.reason ?? "move_failed",
          candidateRef: decision.candidateRef,
        });
        await input.ports.cleanupStaging();
        continue;
      }

      await input.ports.saveCheckpoint({
        episodeCode: decision.episodeCode,
        phase: "verify_playable",
        reason: "landed",
        candidateRef: decision.candidateRef,
        toFileId: move.toFileId,
      });
      const probe = await input.ports.verifyPlayable({ fileId: move.toFileId });
      if (!probe.playable) {
        // 探测失败：保留原映射（不落库），旧副本继续可用。
        items.push({ ...base, phase: "failed", reason: probe.reason ?? "not_playable", toFileId: move.toFileId });
        await input.ports.saveCheckpoint({
          episodeCode: decision.episodeCode,
          phase: "failed",
          reason: probe.reason ?? "not_playable",
          candidateRef: decision.candidateRef,
          toFileId: move.toFileId,
        });
        await input.ports.cleanupStaging();
        continue;
      }

      const persisted = await input.ports.persistUpgrade({
        episodeCode: decision.episodeCode,
        fileId: move.toFileId,
        sizeBytes: landed.sizeBytes,
        quality: landedQuality,
      });
      if (!persisted.persisted) {
        items.push({ ...base, phase: "failed", reason: persisted.reason ?? "persist_failed", toFileId: move.toFileId });
        await input.ports.saveCheckpoint({
          episodeCode: decision.episodeCode,
          phase: "failed",
          reason: persisted.reason ?? "persist_failed",
          candidateRef: decision.candidateRef,
          toFileId: move.toFileId,
        });
        await input.ports.cleanupStaging();
        continue;
      }

      items.push({ ...base, phase: "done", reason: "upgraded", toFileId: move.toFileId });
      await input.ports.saveCheckpoint({
        episodeCode: decision.episodeCode,
        phase: "done",
        reason: "upgraded",
        candidateRef: decision.candidateRef,
        toFileId: move.toFileId,
      });
      await input.ports.cleanupStaging();
    } catch (error) {
      const reason = `upgrade_error:${error instanceof Error ? error.message : String(error)}`;
      items.push({ ...base, phase: "failed", reason });
      await input.ports.saveCheckpoint({
        episodeCode: decision.episodeCode,
        phase: "failed",
        reason,
        candidateRef: decision.candidateRef,
      });
      try {
        await input.ports.cleanupStaging();
      } catch {
        // 清理失败无害（暂存目录残留，下次巡检清理）。
      }
    }
  }

  return { items, transfersUsed };
}

/** 从 workflow 审计事件里取出本轮的 allow_upgrade 决策（脱敏结构）。 */
export function upgradeDecisionsFromAudit(events: readonly AuditEvent[]): UpgradeDecisionAudit[] {
  const out: UpgradeDecisionAudit[] = [];
  for (const event of events) {
    if (event.type !== "upgrade_decision") continue;
    const data = event.data as { decisions?: unknown } | undefined;
    if (!Array.isArray(data?.decisions)) continue;
    for (const raw of data.decisions) {
      const d = raw as Record<string, unknown>;
      if (typeof d["episodeCode"] !== "string") continue;
      out.push({
        episodeCode: d["episodeCode"],
        verdict: String(d["verdict"] ?? ""),
        reason: String(d["reason"] ?? ""),
        candidateRef: typeof d["candidateRef"] === "string" ? d["candidateRef"] : null,
        shareKey: typeof d["shareKey"] === "string" ? d["shareKey"] : null,
      });
    }
  }
  return out;
}
