import { describe, expect, it } from "vitest";
import {
  executePrimaryUpgrades,
  landedQualityProvesUpgrade,
  primaryUpgradeEnabled,
  upgradeDecisionsFromAudit,
  type UpgradeExecutionPorts,
} from "../src/acquisition-v2/upgrade-executor.js";
import { parseQualityFromText, serializeQualityEvidence } from "../src/media-quality.js";

/** CN-03 v1.3 — 实际升级执行端（用户已授权「开启实际升级」）。 */

const PRIMARY = "cs_pan123";
const SECONDARY = "cs_quark";
const q1080 = serializeQualityEvidence(parseQualityFromText("S01E205.2020.1080p.WEB-DL", "filename"))!;
const q4k = serializeQualityEvidence(parseQualityFromText("S01E205.2020.2160p.WEB-DL", "filename"))!;
const q720 = serializeQualityEvidence(parseQualityFromText("S01E205.2020.720p", "filename"))!;

const decision = (over: Partial<{ episodeCode: string; verdict: string; candidateRef: string | null }> = {}) => ({
  episodeCode: "S01E205",
  verdict: "allow_upgrade",
  reason: "primary_upgrade_verified",
  candidateRef: "cand_123_4k",
  shareKey: "123:aaaa-bbbb",
  ...over,
});

function makePorts(over: Partial<UpgradeExecutionPorts> & { existing?: Array<{ storageId: string; quality: string | null; fileStatus?: string }>; landedName?: string; playable?: boolean; transferOk?: boolean; moveOk?: boolean } = {}) {
  const calls: string[] = [];
  const checkpoints: Array<{ phase: string; reason: string }> = [];
  const persisted: Array<{ episodeCode: string; fileId: string; quality: string | null }> = [];
  const ports: UpgradeExecutionPorts = {
    existingCopies: async () =>
      (over.existing ?? [
        { storageId: PRIMARY, quality: q1080, fileStatus: "present" },
        { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
      ]),
    transferToStaging: async () => {
      calls.push("transfer");
      return { ok: over.transferOk ?? true };
    },
    findLandedFile: async () => {
      calls.push("findLanded");
      return { fileId: "file_205_4k", name: over.landedName ?? "凡人修仙传.S01E205.2020.2160p.WEB-DL.H265.mkv", sizeBytes: 5_000_000_000 };
    },
    landToSeason: async () => {
      calls.push("land");
      return over.moveOk === false ? { moved: false, reason: "move_failed" } : { moved: true, toFileId: "landed_205_4k" };
    },
    verifyPlayable: async () => {
      calls.push("probe");
      return over.playable === false ? { playable: false, reason: "http_403" } : { playable: true };
    },
    persistUpgrade: async (p) => {
      calls.push("persist");
      persisted.push({ episodeCode: p.episodeCode, fileId: p.fileId, quality: p.quality });
      return { persisted: true };
    },
    cleanupStaging: async () => {
      calls.push("cleanup");
    },
    saveCheckpoint: async (r) => {
      checkpoints.push({ phase: r.phase, reason: r.reason });
    },
    now: () => "2026-12-20T00:00:00.000Z",
    ...over,
  };
  return { ports, calls, checkpoints, persisted };
}

describe("CN-03 实际升级 — 默认开关", () => {
  it("默认开启（用户已授权）；MEDIARY_SCOUT_PRIMARY_UPGRADE=0 可一键回退原巡检", () => {
    expect(primaryUpgradeEnabled({})).toBe(true);
    expect(primaryUpgradeEnabled({ MEDIARY_SCOUT_PRIMARY_UPGRADE: "0" })).toBe(false);
  });
});

describe("CN-03 实际升级 — 决策过滤", () => {
  it("只取 verdict=allow_upgrade 且有 candidateRef 的决策", () => {
    const decisions = upgradeDecisionsFromAudit([
      {
        type: "upgrade_decision",
        message: "x",
        data: {
          decisions: [
            { episodeCode: "S01E205", verdict: "allow_upgrade", reason: "primary_upgrade_verified", candidateRef: "c1", shareKey: "123:a" },
            { episodeCode: "S01E206", verdict: "refuse", reason: "episode_not_in_listing", candidateRef: null, shareKey: null },
            { episodeCode: "S01E207", verdict: "skip", reason: "preview_budget_exhausted", candidateRef: null, shareKey: null },
          ],
        },
      },
    ]);
    expect(decisions).toHaveLength(3);
    expect(decisions.filter((d) => d.verdict === "allow_upgrade")).toHaveLength(1);
  });
});

describe("CN-03 实际升级 — 落盘画质复核", () => {
  it("落盘 4K vs 主盘 1080p + 副盘 4K → 通过（同档不降级全库最佳）", () => {
    const gate = landedQualityProvesUpgrade({
      episodeCode: "S01E205",
      landedQuality: q4k,
      primaryStorageId: PRIMARY,
      existingCopies: [
        { storageId: PRIMARY, quality: q1080, fileStatus: "present" },
        { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
      ],
    });
    expect(gate).toEqual({ ok: true, reason: "landed_quality_verified" });
  });

  it("落盘仍是 1080p → 拒绝（无画质提升）", () => {
    const gate = landedQualityProvesUpgrade({
      episodeCode: "S01E205",
      landedQuality: q1080,
      primaryStorageId: PRIMARY,
      existingCopies: [{ storageId: PRIMARY, quality: q1080, fileStatus: "present" }],
    });
    expect(gate.ok).toBe(false);
    expect(gate.reason).toBe("primary_already_at_least_as_good");
  });

  it("落盘 1080p 而副盘已有 4K → 拒绝（不得低于副盘可信最佳）", () => {
    const gate = landedQualityProvesUpgrade({
      episodeCode: "S01E205",
      landedQuality: q1080,
      primaryStorageId: PRIMARY,
      existingCopies: [
        { storageId: PRIMARY, quality: q720, fileStatus: "present" },
        { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
      ],
    });
    expect(gate.ok).toBe(false);
    expect(gate.reason).toBe("candidate_not_better_than_secondary_best");
  });

  it("落盘文件名没有可信分辨率 → 无法确认，拒绝", () => {
    const gate = landedQualityProvesUpgrade({
      episodeCode: "S01E205",
      landedQuality: serializeQualityEvidence(parseQualityFromText("凡人修仙传 第205集", "title")),
      primaryStorageId: PRIMARY,
      existingCopies: [{ storageId: PRIMARY, quality: q1080, fileStatus: "present" }],
    });
    expect(gate).toEqual({ ok: false, reason: "landed_quality_unreliable" });
  });
});

describe("CN-03 实际升级 — 端到端（假端口）", () => {
  it("allow_upgrade → 转存 → 落盘复验 → 可播 → 落库，旧文件不删", async () => {
    const { ports, calls, persisted, checkpoints } = makePorts();
    const result = await executePrimaryUpgrades({ decisions: [decision()], primaryStorageId: PRIMARY, ports });
    expect(result.transfersUsed).toBe(1);
    expect(result.items[0]).toMatchObject({ episodeCode: "S01E205", phase: "done", reason: "upgraded" });
    expect(calls).toContain("transfer");
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.fileId).toBe("landed_205_4k");
    expect(checkpoints.map((c) => c.phase)).toContain("done");
  });

  it("每季每轮最多 1 次额外转存：第二集被预算拦下（skipped / budget_exhausted）", async () => {
    const { ports, calls } = makePorts();
    const result = await executePrimaryUpgrades({
      decisions: [decision(), decision({ episodeCode: "S01E206", candidateRef: "cand_2" })],
      primaryStorageId: PRIMARY,
      ports,
    });
    expect(result.transfersUsed).toBe(1);
    expect(result.items[1]).toMatchObject({ episodeCode: "S01E206", phase: "skipped", reason: "budget_exhausted" });
    expect(calls.filter((c) => c === "transfer")).toHaveLength(1);
  });

  it("可播探测失败 → 不落库、保留原映射", async () => {
    const { ports, persisted, checkpoints } = makePorts({ playable: false });
    const result = await executePrimaryUpgrades({ decisions: [decision()], primaryStorageId: PRIMARY, ports });
    expect(result.items[0]).toMatchObject({ phase: "failed", reason: "http_403" });
    expect(persisted).toHaveLength(0);
    expect(checkpoints.some((c) => c.phase === "failed")).toBe(true);
  });

  it("落盘画质不达标 → 不落库（即便预览时看起来是 4K）", async () => {
    const { ports, persisted } = makePorts({
      landedName: "凡人修仙传.S01E205.2020.1080p.WEB-DL.mkv",
      existing: [{ storageId: PRIMARY, quality: q1080, fileStatus: "present" }],
    });
    const result = await executePrimaryUpgrades({ decisions: [decision()], primaryStorageId: PRIMARY, ports });
    expect(result.items[0]).toMatchObject({ phase: "failed", reason: "primary_already_at_least_as_good" });
    expect(persisted).toHaveLength(0);
  });

  it("转存失败 → 失败但不落库，仍清理暂存", async () => {
    const { ports, calls, persisted } = makePorts({ transferOk: false });
    const result = await executePrimaryUpgrades({ decisions: [decision()], primaryStorageId: PRIMARY, ports });
    expect(result.items[0]).toMatchObject({ phase: "failed" });
    expect(persisted).toHaveLength(0);
    expect(calls).toContain("cleanup");
  });

  it("一集异常不影响其它集（失败隔离）", async () => {
    const { ports } = makePorts({
      transferToStaging: async ({ episodeCode }) => {
        if (episodeCode === "S01E205") throw new Error("boom");
        return { ok: true };
      },
    });
    const result = await executePrimaryUpgrades({
      decisions: [decision(), decision({ episodeCode: "S01E206", candidateRef: "cand_2" })],
      primaryStorageId: PRIMARY,
      ports,
      maxTransfers: 2,
    });
    expect(result.items[0]).toMatchObject({ episodeCode: "S01E205", phase: "failed" });
    expect(result.items[1]).toMatchObject({ episodeCode: "S01E206", phase: "done" });
  });

  it("重入幂等：主盘已是 4K 时不再转存（决策侧已不会 allow，落盘复核也拦）", async () => {
    const { ports, calls } = makePorts({
      existing: [
        { storageId: PRIMARY, quality: q4k, fileStatus: "present" },
        { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
      ],
    });
    const result = await executePrimaryUpgrades({ decisions: [decision()], primaryStorageId: PRIMARY, ports });
    expect(result.items[0]).toMatchObject({ phase: "failed", reason: "primary_already_at_least_as_good" });
    expect(calls).not.toContain("persist");
  });
});
