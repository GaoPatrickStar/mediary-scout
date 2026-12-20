import { describe, expect, it } from "vitest";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import { runSeasonPrimaryUpgradeWiring } from "../src/acquisition-v2/upgrade-wiring.js";
import type { AcquisitionDriveContext, StorageExecutor } from "../src/ports.js";
import type { MediaTitle, ResourceSnapshot, TrackedSeason, VerifiedFile } from "../src/domain.js";
import { parseQualityFromText, serializeQualityEvidence } from "../src/media-quality.js";

const PRIMARY = "storage-123";
const SECONDARY = "storage-quark";
const SEASON_ID = "season-1";
const SEASON_DIR = "123_season_dir";

const q1080 = serializeQualityEvidence(parseQualityFromText("S01E205.2020.1080p.WEB-DL", "filename"))!;
const q4k = serializeQualityEvidence(parseQualityFromText("S01E205.2020.2160p.WEB-DL", "filename"))!;

const season: TrackedSeason = {
  id: SEASON_ID,
  mediaTitleId: "title-1",
  seasonNumber: 1,
  status: "active",
  qualityPreference: "high",
  storageDirectoryId: SEASON_DIR,
  totalEpisodes: 211,
  latestAiredEpisode: 204,
  latestAiredSource: "metadata",
};

const snapshot: ResourceSnapshot = {
  id: "snap-1",
  provider: "pansou",
  keyword: "凡人修仙传",
  createdAt: "2026-12-19T15:57:00.000Z",
  candidates: [
    {
      id: "cand_123_4k",
      snapshotId: "snap-1",
      index: 0,
      title: "凡人修仙传 年番4 4K 高码率 第205集",
      type: "123",
      source: "pansou",
      providerPayload: { url: "https://123pan.com/s/aaaa-bbbb", password: "Qiye" },
    },
  ],
};

function makeExecutor(options: { landedName?: string; playable?: boolean } = {}) {
  const stagingDir = "upgrade_staging";
  const stagingFiles = new Map<string, VerifiedFile>();
  const seasonFiles = new Map<string, VerifiedFile>();
  const calls = { transfer: 0, move: 0, removeDir: 0 };
  const executor = {
    async createDirectory() {
      return stagingDir;
    },
    async listVideoFiles(directoryId: string) {
      if (directoryId === stagingDir) return [...stagingFiles.values()];
      if (directoryId === SEASON_DIR) return [...seasonFiles.values()];
      return [];
    },
    async listUnparsedVideoFiles() {
      return [];
    },
    async renameFile() {},
    async transfer() {
      calls.transfer += 1;
      stagingFiles.set("staged-205", {
        id: "staged-205",
        name: options.landedName ?? "凡人修仙传.S01E205.2020.2160p.WEB-DL.H265.mkv",
        sizeBytes: 5_000_000_000,
      } as VerifiedFile);
      return { id: "t1", workflowRunId: "run_upgrade", candidateId: "cand_123_4k", status: "succeeded", materializedFileIds: ["staged-205"] };
    },
    async moveFiles({ fileIds }: { fileIds: string[]; targetDirectoryId: string }) {
      calls.move += 1;
      const moved = fileIds.map((id) => {
        const file = stagingFiles.get(id);
        stagingFiles.delete(id);
        const to = `landed-${id}`;
        if (file) seasonFiles.set(to, { ...file, id: to } as VerifiedFile);
        return to;
      });
      return { moved };
    },
    async deleteFiles() {
      return { deleted: [] };
    },
    async removeDirectory() {
      calls.removeDir += 1;
      return { removed: true };
    },
    async getDownloadUrl() {
      return { url: "https://cdn.example/205.mkv" };
    },
    // Remaining StorageExecutor members are unused by this path.
  } as unknown as StorageExecutor;
  return { executor, calls, seasonFiles };
}

const drive = (executor: StorageExecutor): AcquisitionDriveContext =>
  ({
    storageId: PRIMARY,
    provider: "pan123",
    label: "123",
    storage: executor,
    parents: { tv: "tv", anime: "anime", movies: "movies" },
    space: null,
  }) as AcquisitionDriveContext;

describe("CN-03 实际升级 — 生产接线", () => {
  it("allow_upgrade 决策 → 转存主盘 → 落盘复验 → 可播 → 写 episode_copies（旧副本行保留）", async () => {
    const repository = new InMemoryWorkflowRepository();
    await repository.upsertEpisodeCopies!([
      {
        trackedSeasonId: SEASON_ID,
        episodeCode: "S01E205",
        storageId: PRIMARY,
        fileIds: ["old-205-1080"],
        sizeBytes: 547_000_000,
        quality: q1080,
        runId: "run-old",
        recordedAt: "2026-12-19T15:30:00.000Z",
      },
    ]);
    const { executor, calls } = makeExecutor();
    const result = await runSeasonPrimaryUpgradeWiring({
      season,
      runId: "run-upgrade-1",
      now: () => "2026-12-20T00:00:00.000Z",
      primaryStorageId: PRIMARY,
      drives: [drive(executor)],
      repository,
      resourceSnapshots: [snapshot],
      runAuditEvents: [
        {
          type: "upgrade_decision",
          message: "x",
          data: {
            decisions: [
              {
                episodeCode: "S01E205",
                verdict: "allow_upgrade",
                reason: "primary_upgrade_verified",
                candidateRef: "cand_123_4k",
                shareKey: "123:aaaa-bbbb",
              },
            ],
          },
        },
      ],
      probePlayable: async () => ({ playable: true }),
      nativeChineseAudio: true,
    });
    expect(result.executed.transfersUsed).toBe(1);
    expect(result.executed.items[0]).toMatchObject({ episodeCode: "S01E205", phase: "done", reason: "upgraded" });
    expect(calls.transfer).toBe(1);
    expect(calls.move).toBe(1);
    expect(calls.removeDir).toBe(1);
    const copies = await repository.listEpisodeCopies!(SEASON_ID);
    const row = copies.find((c) => c.episodeCode === "S01E205" && c.storageId === PRIMARY)!;
    expect(row.fileIds).toEqual(["landed-staged-205"]);
    expect(result.auditEvents.some((e) => e.type === "upgrade_result" && (e.data as { phase?: string }).phase === "done")).toBe(true);
  });

  it("保护列表 unknown → 整季不动（fail-closed）", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { executor, calls } = makeExecutor();
    const result = await runSeasonPrimaryUpgradeWiring({
      season,
      runId: "run-upgrade-2",
      now: () => "2026-12-20T00:00:00.000Z",
      primaryStorageId: PRIMARY,
      drives: [drive(executor)],
      repository,
      resourceSnapshots: [snapshot],
      runAuditEvents: [
        { type: "upgrade_decision", message: "x", data: { decisions: [{ episodeCode: "S01E205", verdict: "allow_upgrade", candidateRef: "cand_123_4k", reason: "r" }] } },
      ],
      protectedEpisodes: "unknown",
      probePlayable: async () => ({ playable: true }),
      nativeChineseAudio: true,
    });
    expect(result.executed.items).toEqual([]);
    expect(calls.transfer).toBe(0);
  });

  it("被保护的集（手动换源/保留）即使 allow_upgrade 也跳过", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { executor, calls } = makeExecutor();
    const result = await runSeasonPrimaryUpgradeWiring({
      season,
      runId: "run-upgrade-3",
      now: () => "2026-12-20T00:00:00.000Z",
      primaryStorageId: PRIMARY,
      drives: [drive(executor)],
      repository,
      resourceSnapshots: [snapshot],
      runAuditEvents: [
        { type: "upgrade_decision", message: "x", data: { decisions: [{ episodeCode: "S01E205", verdict: "allow_upgrade", candidateRef: "cand_123_4k", reason: "r" }] } },
      ],
      protectedEpisodes: ["S01E205"],
      probePlayable: async () => ({ playable: true }),
      nativeChineseAudio: true,
    });
    expect(result.executed.items).toEqual([]);
    expect(calls.transfer).toBe(0);
  });

  it("可播探测失败 → 不写库（原副本仍是指针）", async () => {
    const repository = new InMemoryWorkflowRepository();
    await repository.upsertEpisodeCopies!([
      {
        trackedSeasonId: SEASON_ID,
        episodeCode: "S01E205",
        storageId: PRIMARY,
        fileIds: ["old-205-1080"],
        sizeBytes: 547_000_000,
        quality: q1080,
        runId: "run-old",
        recordedAt: "2026-12-19T15:30:00.000Z",
      },
    ]);
    const { executor } = makeExecutor();
    const result = await runSeasonPrimaryUpgradeWiring({
      season,
      runId: "run-upgrade-4",
      now: () => "2026-12-20T00:00:00.000Z",
      primaryStorageId: PRIMARY,
      drives: [drive(executor)],
      repository,
      resourceSnapshots: [snapshot],
      runAuditEvents: [
        { type: "upgrade_decision", message: "x", data: { decisions: [{ episodeCode: "S01E205", verdict: "allow_upgrade", candidateRef: "cand_123_4k", reason: "r" }] } },
      ],
      probePlayable: async () => ({ playable: false, reason: "http_403" }),
      nativeChineseAudio: true,
    });
    expect(result.executed.items[0]).toMatchObject({ phase: "failed", reason: "http_403" });
    const copies = await repository.listEpisodeCopies!(SEASON_ID);
    const row = copies.find((c) => c.episodeCode === "S01E205" && c.storageId === PRIMARY)!;
    expect(row.fileIds).toEqual(["old-205-1080"]);
  });
  it("非国产片：落盘文件没有中字/音轨证据 → 不写库（保留原映射）", async () => {
    const repository = new InMemoryWorkflowRepository();
    await repository.upsertEpisodeCopies!([
      {
        trackedSeasonId: SEASON_ID,
        episodeCode: "S01E205",
        storageId: PRIMARY,
        fileIds: ["old-205-1080"],
        sizeBytes: 547_000_000,
        quality: q1080,
        runId: "run-old",
        recordedAt: "2026-12-19T15:30:00.000Z",
      },
    ]);
    const { executor } = makeExecutor();
    const result = await runSeasonPrimaryUpgradeWiring({
      season,
      runId: "run-upgrade-5",
      now: () => "2026-12-20T00:00:00.000Z",
      primaryStorageId: PRIMARY,
      drives: [drive(executor)],
      repository,
      resourceSnapshots: [snapshot],
      runAuditEvents: [
        { type: "upgrade_decision", message: "x", data: { decisions: [{ episodeCode: "S01E205", verdict: "allow_upgrade", candidateRef: "cand_123_4k", reason: "r" }] } },
      ],
      probePlayable: async () => ({ playable: true }),
      nativeChineseAudio: false,
    });
    // 文件名既没有音轨编码也没有中字标记 → 先卡在音轨无法证实（都不会写库）。
    expect(result.executed.items[0]).toMatchObject({ phase: "failed", reason: "audio_track_unverified" });
    const copies = await repository.listEpisodeCopies!(SEASON_ID);
    const row = copies.find((c) => c.episodeCode === "S01E205" && c.storageId === PRIMARY)!;
    expect(row.fileIds).toEqual(["old-205-1080"]);
  });

  it("非国产片：落盘文件名带中字 → 通过字幕/音轨闸门并写库", async () => {
    const repository = new InMemoryWorkflowRepository();
    await repository.upsertEpisodeCopies!([
      {
        trackedSeasonId: SEASON_ID,
        episodeCode: "S01E205",
        storageId: PRIMARY,
        fileIds: ["old-205-1080"],
        sizeBytes: 547_000_000,
        quality: q1080,
        runId: "run-old",
        recordedAt: "2026-12-19T15:30:00.000Z",
      },
    ]);
    const { executor } = makeExecutor({
      landedName: "凡人修仙传.S01E205.2020.2160p.WEB-DL.H265.AAC.中英双字.mkv",
    });
    const result = await runSeasonPrimaryUpgradeWiring({
      season,
      runId: "run-upgrade-6",
      now: () => "2026-12-20T00:00:00.000Z",
      primaryStorageId: PRIMARY,
      drives: [drive(executor)],
      repository,
      resourceSnapshots: [snapshot],
      runAuditEvents: [
        { type: "upgrade_decision", message: "x", data: { decisions: [{ episodeCode: "S01E205", verdict: "allow_upgrade", candidateRef: "cand_123_4k", reason: "r" }] } },
      ],
      probePlayable: async () => ({ playable: true }),
      nativeChineseAudio: false,
    });
    expect(result.executed.items[0]).toMatchObject({ phase: "done", reason: "upgraded" });
  });
});
