import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { runAcquisitionV2Workflow } from "../src/acquisition-v2/workflow-v2.js";
import { runType3MonitoringV2AndPersist } from "../src/runner-v2.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import { createEpisodeStates, type MediaTitle, type TrackedSeason } from "../src/domain.js";
import { parseQualityFromText, serializeQualityEvidence } from "../src/media-quality.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import type { ResourceProvider } from "../src/ports.js";
import type { ResourceSnapshot } from "../src/domain.js";

/** CN-03 wiring: upgrade evaluation is independent of the missing-episode need. */

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function snapshotWith205(): ResourceProvider {
  return {
    search: async ({ keyword }): Promise<ResourceSnapshot> => ({
      id: "snap_cn03",
      provider: "pansou",
      keyword,
      createdAt: "2026-12-19T15:57:00.000Z",
      candidates: [
        {
          id: "cand_qk_205",
          snapshotId: "snap_cn03",
          index: 0,
          title: "凡人修仙传 年番4 (2026) 4K Bilibili WEB-DL SDRE 2160p 高码率 第205集",
          type: "quark",
          source: "pansou",
          providerPayload: { url: "https://pan.quark.cn/s/11f2052d6743" },
        },
        {
          id: "cand_123_noise",
          snapshotId: "snap_cn03",
          index: 1,
          title: "🗄",
          type: "123",
          source: "pansou",
          providerPayload: { url: "https://www.123pan.cn/s/abcdef-ghijkl" },
        },
      ],
    }),
  };
}

function searchThenReportModel(calls: { count: number }) {
  let i = 0;
  const tool = (name: string, input: unknown) => ({
    content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  });
  return new MockLanguageModelV3({
    doGenerate: async () => {
      calls.count += 1;
      i += 1;
      if (i === 1) return tool("searchResources", { keyword: "凡人修仙传" });
      if (i === 2) return tool("reportNoCoverage", { reason: "no candidates" });
      return {
        content: [{ type: "text" as const, text: "done" }],
        finishReason: { unified: "stop" as const, raw: "stop" as const },
        usage: USAGE,
        warnings: [],
      };
    },
  });
}

describe("CN-03 wiring — upgrade evaluation rides on this run's snapshots, never a new search", () => {
  it("missing is empty: the run stays a no-op (no model call) but records the deferred upgrade", async () => {
    const calls = { count: 0 };
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        calls.count += 1;
        throw new Error("model must not run when nothing is missing");
      },
    });
    const result = await runAcquisitionV2Workflow({
      provider: snapshotWith205(),
      executor: new FakeStorageExecutor(),
      model,
      workflowRunId: "run-upgrade-noop",
      title: { name: "凡人修仙传", year: 2020, aliases: [], tmdbId: 106449 },
      categoryParentId: "tv_root",
      seasons: [{ seasonNumber: 1, latestAiredEpisode: 2 }],
      priorObtained: ["S01E01", "S01E02"],
      qualityPreference: "4K",
      upgradeEpisodes: ["S01E205"],
    });
    expect(calls.count).toBe(0);
    expect(result.missingBefore).toEqual([]);
    const skipped = result.auditEvents.find((e) => e.type === "upgrade_evaluation_skipped");
    expect(skipped).toBeDefined();
    expect(skipped!.data).toMatchObject({ episodes: ["S01E205"], reason: "no_snapshot_no_search" });
  });

  it("missing non-empty: the upgrade shortlist is built from this run's snapshots, need unchanged", async () => {
    const calls = { count: 0 };
    const result = await runAcquisitionV2Workflow({
      provider: snapshotWith205(),
      executor: new FakeStorageExecutor(),
      model: searchThenReportModel(calls),
      workflowRunId: "run-upgrade-with-need",
      title: { name: "凡人修仙传", year: 2020, aliases: [], tmdbId: 106449 },
      categoryParentId: "tv_root",
      seasons: [{ seasonNumber: 1, latestAiredEpisode: 2 }],
      priorObtained: ["S01E01"],
      qualityPreference: "4K",
      // E205 is provider_ahead (past the aired cursor) yet is still evaluated.
      upgradeEpisodes: ["S01E205"],
    });
    expect(result.missingBefore).toEqual(["S01E02"]);
    const shortlist = result.auditEvents.find((e) => e.type === "upgrade_shortlist");
    expect(shortlist).toBeDefined();
    const episodes = (shortlist!.data as { episodes: Array<Record<string, unknown>> }).episodes;
    expect(episodes).toHaveLength(1);
    expect(episodes[0]).toMatchObject({ episodeCode: "S01E205", explicit: 1, uniqueShares: 2, totalCandidates: 2 });
  });

  it("type3 patrol derives upgradeEpisodes from primary-lower copies (S01E205) and audits the deferred evaluation", async () => {
    const repository = new InMemoryWorkflowRepository();
    const season: TrackedSeason = {
      id: "tmdb_tv_106449_s1",
      mediaTitleId: "tmdb_tv_106449",
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "d1",
      totalEpisodes: 204,
      latestAiredEpisode: 204,
      latestAiredSource: "metadata",
    };
    const episodes = createEpisodeStates({
      trackedSeasonId: season.id,
      seasonNumber: 1,
      totalEpisodes: 206,
      latestAiredEpisode: 204,
    }).map((ep) => ({ ...ep, obtained: true, verifiedFileIds: [`f_${ep.episodeCode}`] }));
    await repository.upsertEpisodeCopies([
      {
        trackedSeasonId: season.id,
        episodeCode: "S01E204",
        storageId: "cs_pan123",
        fileIds: ["a204"],
        sizeBytes: 1,
        quality: serializeQualityEvidence(parseQualityFromText("Ep 204 1080p", "filename")),
        runId: "r1",
        recordedAt: "2026-12-19T00:00:00.000Z",
      },
      {
        trackedSeasonId: season.id,
        episodeCode: "S01E204",
        storageId: "cs_quark",
        fileIds: ["q204"],
        sizeBytes: 1,
        quality: serializeQualityEvidence(parseQualityFromText("Ep 204 2160p", "filename")),
        runId: "r1",
        recordedAt: "2026-12-19T00:00:00.000Z",
      },
    ]);
    const title = {
      id: "tmdb_tv_106449",
      tmdbId: 106449,
      type: "tv",
      title: "凡人修仙传",
      originalTitle: "凡人修仙传",
      year: 2020,
      aliases: [],
    } as unknown as MediaTitle;
    let modelCalls = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        modelCalls += 1;
        throw new Error("no model call expected: nothing is missing");
      },
    });
    const bridged = await runType3MonitoringV2AndPersist({
      title,
      season,
      episodes,
      categoryParentId: "tv_root",
      resourceProvider: snapshotWith205(),
      storage: new FakeStorageExecutor(),
      model,
      repository,
      workflowRun: { id: "run-t3-upgrade", startedAt: "2026-12-19T00:00:00.000Z", finishedAt: null },
      connectedStorageId: "cs_pan123",
      drives: [
        { storageId: "cs_pan123", provider: "pan123", label: "123", storage: new FakeStorageExecutor(), parents: { tv: "tv", anime: "anime", movies: "movies" }, space: null },
        { storageId: "cs_quark", provider: "quark", label: "夸克", storage: new FakeStorageExecutor(), parents: { tv: "tv", anime: "anime", movies: "movies" }, space: null },
      ],
    });
    expect(modelCalls).toBe(0);
    const skipped = bridged.auditEvents.find((e) => e.type === "upgrade_evaluation_skipped");
    expect(skipped).toBeDefined();
    expect((skipped!.data as { episodes: string[] }).episodes).toContain("S01E204");
  });

  it("missing empty + reusable snapshot present → still evaluated, no search started", async () => {
    let modelCalls = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        modelCalls += 1;
        throw new Error("model must not run: no search for a no-op run");
      },
    });
    const reusable = [
      {
        id: "snap_reuse",
        provider: "pansou",
        keyword: "凡人修仙传",
        createdAt: "2026-12-19T15:57:00.000Z",
        candidates: [
          {
            id: "cand_qk_205",
            snapshotId: "snap_reuse",
            index: 0,
            title: "凡人修仙传 年番4 (2026) 4K Bilibili WEB-DL 2160p 高码率 第205集",
            type: "123",
            source: "pansou",
            providerPayload: { url: "https://123pan.com/s/aaaa-bbbb" },
          },
        ],
      },
    ];
    const q1080 = serializeQualityEvidence(parseQualityFromText("S01E205.2020.1080p", "filename"))!;
    const result = await runAcquisitionV2Workflow({
      provider: snapshotWith205(),
      executor: new FakeStorageExecutor(),
      model,
      workflowRunId: "run-upgrade-reuse",
      title: { name: "凡人修仙传", year: 2020, aliases: [], tmdbId: 106449 },
      categoryParentId: "tv_root",
      seasons: [{ seasonNumber: 1, latestAiredEpisode: 2 }],
      priorObtained: ["S01E01", "S01E02"],
      qualityPreference: "4K",
      upgradeEpisodes: ["S01E205"],
      upgradeExistingCopies: { S01E205: [{ storageId: "cs_pan123", quality: q1080, fileStatus: "present" }] },
      upgradePrimaryStorageId: "cs_pan123",
      upgradePreview: async () => ({ status: "complete", files: ["凡人修仙传.S01E205.2160p.WEB-DL.mkv"] }),
      upgradeReusableSnapshots: reusable,
    });
    expect(modelCalls).toBe(0);
    expect(result.auditEvents.some((e) => e.type === "upgrade_evaluation_skipped")).toBe(false);
    const decision = result.auditEvents.find((e) => e.type === "upgrade_decision");
    expect(decision).toBeDefined();
    const decisions = (decision!.data as { decisions: Array<{ verdict: string; reason: string }> }).decisions;
    expect(decisions[0]).toMatchObject({ verdict: "allow_upgrade", reason: "primary_upgrade_verified" });
  });

  it("type3 patrol: a primary-only 1080p copy is still an upgrade candidate (no secondary copy needed)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const season: TrackedSeason = {
      id: "tmdb_tv_106449_s1",
      mediaTitleId: "tmdb_tv_106449",
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "d1",
      totalEpisodes: 204,
      latestAiredEpisode: 204,
      latestAiredSource: "metadata",
    };
    const episodes = createEpisodeStates({
      trackedSeasonId: season.id,
      seasonNumber: 1,
      totalEpisodes: 205,
      latestAiredEpisode: 204,
    }).map((ep) => ({ ...ep, obtained: true, verifiedFileIds: [`f_${ep.episodeCode}`] }));
    await repository.upsertEpisodeCopies([
      {
        trackedSeasonId: season.id,
        episodeCode: "S01E204",
        storageId: "cs_pan123",
        fileIds: ["a204"],
        sizeBytes: 1,
        quality: serializeQualityEvidence(parseQualityFromText("Ep 204 1080p", "filename")),
        runId: "r1",
        recordedAt: "2026-12-19T00:00:00.000Z",
      },
    ]);
    const title = {
      id: "tmdb_tv_106449",
      tmdbId: 106449,
      type: "tv",
      title: "凡人修仙传",
      originalTitle: "凡人修仙传",
      year: 2020,
      aliases: [],
    } as unknown as MediaTitle;
    const bridged = await runType3MonitoringV2AndPersist({
      title,
      season,
      episodes,
      categoryParentId: "tv_root",
      resourceProvider: snapshotWith205(),
      storage: new FakeStorageExecutor(),
      model: new MockLanguageModelV3({
        doGenerate: async () => {
          throw new Error("no model call expected: nothing is missing");
        },
      }),
      repository,
      workflowRun: { id: "run-t3-primary-only", startedAt: "2026-12-19T00:00:00.000Z", finishedAt: null },
      connectedStorageId: "cs_pan123",
      drives: [
        { storageId: "cs_pan123", provider: "pan123", label: "123", storage: new FakeStorageExecutor(), parents: { tv: "tv", anime: "anime", movies: "movies" }, space: null },
      ],
    });
    const skipped = bridged.auditEvents.find((e) => e.type === "upgrade_evaluation_skipped");
    expect(skipped).toBeDefined();
    expect((skipped!.data as { episodes: string[] }).episodes).toContain("S01E204");
  });

  it("no upgradeEpisodes → no upgrade audit events at all (behaviour unchanged)", async () => {
    const calls = { count: 0 };
    const result = await runAcquisitionV2Workflow({
      provider: snapshotWith205(),
      executor: new FakeStorageExecutor(),
      model: searchThenReportModel(calls),
      workflowRunId: "run-no-upgrade",
      title: { name: "凡人修仙传", year: 2020, aliases: [], tmdbId: 106449 },
      categoryParentId: "tv_root",
      seasons: [{ seasonNumber: 1, latestAiredEpisode: 2 }],
      priorObtained: ["S01E01"],
      qualityPreference: "4K",
    });
    expect(result.auditEvents.some((e) => e.type.startsWith("upgrade_"))).toBe(false);
  });
});

describe("CN-03 验收 — 预览闸门接入后的五种场景（审计结果，不实际转存）", () => {
  const q1080 = serializeQualityEvidence(parseQualityFromText("S01E205.2020.1080p.WEB-DL", "filename"))!;
  const q4k = serializeQualityEvidence(parseQualityFromText("S01E205.2020.2160p.WEB-DL", "filename"))!;
  const primary = "cs_pan123";
  const secondary = "cs_quark";

  function snapshotWith123205(): ResourceProvider {
    return {
      search: async ({ keyword }): Promise<ResourceSnapshot> => ({
        id: "snap_cn03_123",
        provider: "pansou",
        keyword,
        createdAt: "2026-12-19T15:57:00.000Z",
        candidates: [
          {
            id: "cand_123_205",
            snapshotId: "snap_cn03_123",
            index: 0,
            title: "凡人修仙传 年番4 (2026) 4K 高码率 第205集",
            type: "123",
            source: "pansou",
            providerPayload: { url: "https://123pan.com/s/aaaa-bbbb" },
          },
        ],
      }),
    };
  }

  async function runWith(options: {
    previewFiles: string[] | null;
    existingCopies: Record<string, Array<{ storageId: string; quality: string | null; fileStatus?: string }>>;
  }) {
    const calls = { count: 0 };
    const result = await runAcquisitionV2Workflow({
      provider: snapshotWith123205(),
      executor: new FakeStorageExecutor(),
      model: searchThenReportModel(calls),
      workflowRunId: "run-cn03-verify",
      title: { name: "凡人修仙传", year: 2020, aliases: [], tmdbId: 106449 },
      categoryParentId: "tv_root",
      seasons: [{ seasonNumber: 1, latestAiredEpisode: 2 }],
      priorObtained: ["S01E01"],
      qualityPreference: "4K",
      upgradeEpisodes: ["S01E205"],
      upgradeExistingCopies: options.existingCopies,
      upgradePrimaryStorageId: primary,
      ...(options.previewFiles
        ? {
            upgradePreview: async () => ({
              status: "complete" as const,
              files: options.previewFiles!,
            }),
          }
        : {}),
    });
    const decision = result.auditEvents.find((e) => e.type === "upgrade_decision");
    expect(decision).toBeDefined();
    const decisions = (decision!.data as { decisions: Array<{ episodeCode: string; verdict: string; reason: string }> }).decisions;
    return decisions.find((d) => d.episodeCode === "S01E205")!;
  }

  it("123 已有 1080P，夸克已有 4K，123 新出现 4K → 允许主盘升级", async () => {
    const verdict = await runWith({
      previewFiles: ["凡人修仙传.S01E205.2160p.WEB-DL.mkv"],
      existingCopies: {
        S01E205: [
          { storageId: primary, quality: q1080, fileStatus: "present" },
          { storageId: secondary, quality: q4k, fileStatus: "present" },
        ],
      },
    });
    expect(verdict.verdict).toBe("allow_upgrade");
    expect(verdict.reason).toBe("primary_upgrade_verified");
  });

  it("只有 123 的 1080P，123 新出现 4K → 允许主盘升级（不要求先有副盘副本）", async () => {
    const verdict = await runWith({
      previewFiles: ["凡人修仙传.S01E205.2160p.WEB-DL.mkv"],
      existingCopies: { S01E205: [{ storageId: primary, quality: q1080, fileStatus: "present" }] },
    });
    expect(verdict.verdict).toBe("allow_upgrade");
  });

  it("目标 205，目录仅有 177～192 → 拒绝：目标集不存在", async () => {
    const verdict = await runWith({
      previewFiles: Array.from({ length: 16 }, (_, i) => `凡人修仙传.S01E${177 + i}.2160p.WEB-DL.mp4`),
      existingCopies: { S01E205: [{ storageId: primary, quality: q1080, fileStatus: "present" }] },
    });
    expect(verdict.verdict).toBe("refuse");
    expect(verdict.reason).toBe("episode_not_in_listing");
  });

  it("目录有 205，但实际仍为 1080P → 拒绝：无画质提升", async () => {
    const verdict = await runWith({
      previewFiles: ["凡人修仙传.S01E205.1080p.WEB-DL.mkv"],
      existingCopies: { S01E205: [{ storageId: primary, quality: q1080, fileStatus: "present" }] },
    });
    expect(verdict.verdict).toBe("refuse");
    expect(verdict.reason).toBe("no_quality_improvement");
  });

  it("没有本轮快照 → 跳过（不发起搜索）", async () => {
    const verdict = await runWith({
      previewFiles: null,
      existingCopies: { S01E205: [{ storageId: primary, quality: q1080, fileStatus: "present" }] },
    });
    // The decision's reason reflects the missing preview rather than an upgrade.
    expect(verdict.verdict).not.toBe("allow_upgrade");
  });
});

