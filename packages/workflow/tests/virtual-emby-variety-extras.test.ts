import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  createEpisodeStates,
  ensureVirtualEmbyToken,
  handleVirtualEmbyRequest,
  hashPassword,
  setVirtualEmbyEnabled,
  type MediaTitle,
  type TrackedSeason,
  type VirtualEmbyContext,
} from "../src/index.js";

/**
 * CN-01 simulated acceptance — 现在就出发 S4 附加内容 (加更 / 还有加更 / 第7期花絮特辑).
 * Baseline: 25 official mappings (S04E01–E20 + E47–E51). Extras: 12 加更 + 1 第7期花絮特辑
 * → 38 playable items, extras carry display-only ordering numbers (>= 1000).
 */

const SEASON_ID = "tmdb_tv_231620_s4";
const SEASON_DIR = "qk_s4";

function makeReq(
  method: string,
  path: string,
  opts?: { token?: string; query?: Record<string, string>; body?: unknown },
) {
  const headers = new Headers();
  if (opts?.token) headers.set("X-Emby-Token", opts.token);
  const query = new URLSearchParams(opts?.query ?? {});
  return {
    method,
    pathSegments: path.replace(/^\/+/, "").split("/").filter(Boolean),
    query,
    headers,
    body: opts?.body,
    origin: "http://192.168.1.10:3000",
  };
}

function statusOf(res: Awaited<ReturnType<typeof handleVirtualEmbyRequest>>): number {
  return res.kind === "proxy" || res.kind === "subtitle-proxy" || res.kind === "local-subtitle"
    ? 200
    : res.status;
}

interface S4File {
  providerFileId: string;
  path: string;
  sizeBytes: number;
}

/** 38-file share listing: 20 正片 + 12 加更 + 6 花絮特辑 (5 of which are the baseline). */
function s4Tree(): S4File[] {
  const files: S4File[] = [];
  for (let issue = 1; issue <= 10; issue += 1) {
    const up = `qk_S04E${String(issue * 2 - 1).padStart(2, "0")}`;
    const down = `qk_S04E${String(issue * 2).padStart(2, "0")}`;
    files.push({ providerFileId: up, path: `现在就出发.第${issue}期上-4K.mkv`, sizeBytes: 4_000_000_000 });
    files.push({ providerFileId: down, path: `现在就出发.第${issue}期下-4K.mkv`, sizeBytes: 4_000_000_000 });
  }
  for (let issue = 5; issue <= 10; issue += 1) {
    files.push({ providerFileId: `x_bonus_${issue}`, path: `现在就出发.第${issue}期加更：精彩放送.mkv`, sizeBytes: 900_000_000 });
    files.push({ providerFileId: `x_ebonus_${issue}`, path: `现在就出发.第${issue}期还有加更：未播片段.mp4`, sizeBytes: 800_000_000 });
  }
  // 花絮特辑: issues 5,6,8,9,10 are the baseline (already mapped to E47–E51); 第7期 is unmapped.
  const baselineBtsIssues = [5, 6, 8, 9, 10];
  baselineBtsIssues.forEach((issue, idx) => {
    files.push({
      providerFileId: `qk_S04E${String(47 + idx).padStart(2, "0")}`,
      path: `现在就出发.第${issue}期花絮特辑.mp4`,
      sizeBytes: 500_000_000,
    });
  });
  files.push({ providerFileId: "x_bts_7", path: "现在就出发.第7期花絮特辑.mp4", sizeBytes: 600_000_000 });
  return files;
}

async function seedS4(repo: InMemoryWorkflowRepository) {
  await repo.createAccount({
    id: DEFAULT_ACCOUNT_ID,
    username: "owner",
    passwordHash: await hashPassword("secret-pass-123"),
    groupId: null,
    isOwner: true,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  await repo.upsertConnectedStorage({
    id: "cs_quark",
    accountId: DEFAULT_ACCOUNT_ID,
    provider: "quark",
    providerUid: "u_qk",
    label: "夸克盘",
    payload: { cookie: "__uid=q1" },
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  const title: MediaTitle = {
    id: "tmdb_tv_231620",
    tmdbId: 231620,
    type: "tv",
    title: "现在就出发",
    originalTitle: "现在就出发",
    year: 2023,
    aliases: [],
  };
  const season: TrackedSeason = {
    id: SEASON_ID,
    mediaTitleId: title.id,
    seasonNumber: 4,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: SEASON_DIR,
    totalEpisodes: 51,
    latestAiredEpisode: 50,
    latestAiredSource: "metadata",
  };
  const baselineCodes = [
    ...Array.from({ length: 20 }, (_, i) => `S04E${String(i + 1).padStart(2, "0")}`),
    ...Array.from({ length: 5 }, (_, i) => `S04E${String(47 + i).padStart(2, "0")}`),
  ];
  const baseline = new Set(baselineCodes);
  await repo.saveWorkflowRunSnapshot({
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: "cs_quark",
    title,
    season,
    workflowRun: {
      id: "run_s4_init",
      kind: "type2_init",
      status: "partial",
      trackedSeasonId: SEASON_ID,
      startedAt: "2026-11-01T00:00:00.000Z",
      finishedAt: "2026-11-01T00:05:00.000Z",
      auditEvents: [],
    },
    episodes: createEpisodeStates({
      trackedSeasonId: SEASON_ID,
      seasonNumber: 4,
      totalEpisodes: 51,
      latestAiredEpisode: 50,
    }).map((ep) => ({
      ...ep,
      obtained: baseline.has(ep.episodeCode),
      verifiedFileIds: baseline.has(ep.episodeCode) ? [`qk_${ep.episodeCode}`] : [],
    })),
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  await repo.upsertEpisodeCopies(
    baselineCodes.map((episodeCode) => ({
      trackedSeasonId: SEASON_ID,
      episodeCode,
      storageId: "cs_quark",
      fileIds: [`qk_${episodeCode}`],
      sizeBytes: 4_000_000_000,
      quality: "4K",
      runId: "run_s4_init",
      recordedAt: "2026-11-01T00:05:00.000Z",
    })),
  );
  // TMDB season 4 titles: official names only for 花絮特辑 第5/6/8/9/10 期 (第7期 missing).
  await repo.upsertTmdbEnrichment({
    tmdbKind: "tv",
    tmdbId: 231620,
    seasonNumber: 4,
    seasonData: {
      seasonNumber: 4,
      name: "第 4 季",
      overview: "",
      airDate: null,
      posterPath: null,
      episodes: [
        { episodeNumber: 47, name: "第5期花絮特辑", overview: "", airDate: null, runtimeMinutes: null, stillPath: null, voteAverage: null },
        { episodeNumber: 48, name: "第6期花絮特辑", overview: "", airDate: null, runtimeMinutes: null, stillPath: null, voteAverage: null },
        { episodeNumber: 49, name: "第8期花絮特辑", overview: "", airDate: null, runtimeMinutes: null, stillPath: null, voteAverage: null },
        { episodeNumber: 50, name: "第9期花絮特辑", overview: "", airDate: null, runtimeMinutes: null, stillPath: null, voteAverage: null },
        { episodeNumber: 51, name: "第10期花絮特辑", overview: "", airDate: null, runtimeMinutes: null, stillPath: null, voteAverage: null },
      ],
    },
    fetchedAt: "2026-12-19T00:00:00.000Z",
  });
  await setVirtualEmbyEnabled(repo, true);
  const token = await ensureVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID);
  return { title, season, token };
}

function makeCtx(repo: InMemoryWorkflowRepository): VirtualEmbyContext {
  return {
    repository: repo,
    resolveDownloadLink: vi.fn(async () => ({
      url: "https://dl.quark.example/video.mkv",
      headers: { Cookie: "__puus=fresh" },
      supportsRedirect: false,
    })),
    listDirectoryTree: async ({ directoryId }) =>
      directoryId === SEASON_DIR
        ? s4Tree().map((f) => ({
            providerFileId: f.providerFileId,
            path: f.path,
            sizeBytes: f.sizeBytes,
          }))
        : null,
  };
}

async function listSeasonEpisodes(
  repo: InMemoryWorkflowRepository,
  ctx: VirtualEmbyContext,
  token: string,
): Promise<Array<{ Id: string; Name: string; IndexNumber: number; Type: string }>> {
  const res = await handleVirtualEmbyRequest(
    makeReq("GET", "/Items", { token, query: { ParentId: `sea_tv_231620_4` } }),
    ctx,
  );
  if (res.kind !== "json") throw new Error(`unexpected ${res.kind}`);
  return (res.body as { Items: Array<{ Id: string; Name: string; IndexNumber: number; Type: string }> }).Items;
}

describe("CN-01 S4 variety extras — simulated acceptance", () => {
  it("switch OFF (default): only the 25 baseline episodes are listed, nothing else changes", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { token } = await seedS4(repo);
    const ctx = makeCtx(repo);
    const items = await listSeasonEpisodes(repo, ctx, token);
    expect(items).toHaveLength(25);
    expect(items.some((i) => i.IndexNumber >= 1000)).toBe(false);
  });

  it("switch ON: 25 baseline + 13 extra items (12 加更 + 第7期花絮) = 38 playable, no duplicates", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { token } = await seedS4(repo);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "virtual_emby_variety_extras_seasons", JSON.stringify([SEASON_ID]));
    const ctx = makeCtx(repo);
    const items = await listSeasonEpisodes(repo, ctx, token);
    expect(items).toHaveLength(38);

    const official = items.filter((i) => i.IndexNumber < 1000);
    const extras = items.filter((i) => i.IndexNumber >= 1000);
    expect(official).toHaveLength(25);
    expect(extras).toHaveLength(13);
    // Baseline mappings untouched.
    expect(official.map((i) => i.IndexNumber).sort((a, b) => a - b)).toEqual([
      ...Array.from({ length: 20 }, (_, i) => i + 1),
      47, 48, 49, 50, 51,
    ]);
    // Extras: display-only numbers, never official episode numbers; 第5期 加更 vs 还有加更 distinct.
    expect(new Set(extras.map((i) => i.IndexNumber)).size).toBe(13);
    expect(extras.every((i) => i.Id.startsWith("vx_tv_231620_4_"))).toBe(true);
    const names = extras.map((i) => i.Name);
    expect(names).toContain("加更｜第05期");
    expect(names).toContain("还有加更｜第05期");
    expect(names).toContain("花絮特辑｜第07期");
    expect(names.filter((n) => n.startsWith("加更｜"))).toHaveLength(6);
    expect(names.filter((n) => n.startsWith("还有加更｜"))).toHaveLength(6);
    expect(names.filter((n) => n.startsWith("花絮特辑｜"))).toHaveLength(1);

    // 正片 和 附加 在同一个列表里，用前缀区分：正片｜第1期上… vs 加更｜第01期。
    const officialNames = official.map((i) => i.Name);
    expect(officialNames.every((n) => n.startsWith("正片｜"))).toBe(true);
    // The TMDB/fallback title follows the prefix (this fixture has no TMDB names for E01).
    expect(officialNames.some((n) => n.length > 3)).toBe(true);

    // Refresh twice → identical ids (no duplicate entries).
    const again = await listSeasonEpisodes(repo, ctx, token);
    expect(again.map((i) => i.Id)).toEqual(items.map((i) => i.Id));
  });

  it("each extra plays independently through the stream route (Quark proxy directive)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { token } = await seedS4(repo);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "virtual_emby_variety_extras_seasons", JSON.stringify([SEASON_ID]));
    const ctx = makeCtx(repo);
    const items = await listSeasonEpisodes(repo, ctx, token);
    const extra = items.find((i) => i.Name === "加更｜第05期")!;
    const res = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/${extra.Id}/stream`, { token }),
      ctx,
    );
    expect(statusOf(res)).toBe(200);
    expect(res.kind).toBe("proxy");
    const called = (ctx.resolveDownloadLink as unknown as { mock: { calls: Array<[{ fileId: string }]> } }).mock.calls[0]![0];
    expect(called.fileId).toBe("x_bonus_5");
    // Baseline episode still streams its own file (untouched).
    const base = await handleVirtualEmbyRequest(
      makeReq("GET", `/Videos/ep_tv_231620_4_1/stream`, { token }),
      ctx,
    );
    expect(base.kind).toBe("proxy");
  });

  it("progress for an extra is recorded separately from official episodes", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { token } = await seedS4(repo);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "virtual_emby_variety_extras_seasons", JSON.stringify([SEASON_ID]));
    const ctx = makeCtx(repo);
    const items = await listSeasonEpisodes(repo, ctx, token);
    const extra = items.find((i) => i.Name === "花絮特辑｜第07期")!;
    const res = await handleVirtualEmbyRequest(
      makeReq("POST", "/Sessions/Playing/Progress", {
        token,
        body: { ItemId: extra.Id, PositionTicks: 123_456_789, RunTimeTicks: 1_000_000_000 },
      }),
      ctx,
    );
    if (res.kind === "empty") expect(res.status).toBe(204);
    else expect.fail(`unexpected ${res.kind}`);
    const rows = await repo.listPlaybackProgress!(DEFAULT_ACCOUNT_ID);
    const row = rows.find((r) => r.episodeNumber === extra.IndexNumber);
    expect(row).toBeDefined();
    expect(row!.positionTicks).toBe(123_456_789);
    // The official episode 47 row was NOT touched.
    expect(rows.some((r) => r.episodeNumber === 47)).toBe(false);
  });

  it("TMDB later names an extra as an official episode → same file shown once (no duplicate)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { token } = await seedS4(repo);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "virtual_emby_variety_extras_seasons", JSON.stringify([SEASON_ID]));
    // TMDB now records 第7期花絮特辑 as a real episode slot (E52) and the file already exists on the drive.
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_quark",
      title: (await repo.getTrackedSeasonState?.(SEASON_ID))?.title ?? ({
        id: "tmdb_tv_231620",
        tmdbId: 231620,
        type: "tv",
        title: "现在就出发",
        originalTitle: "现在就出发",
        year: 2023,
        aliases: [],
      } as never),
      season: ({
        id: SEASON_ID,
        mediaTitleId: "tmdb_tv_231620",
        seasonNumber: 4,
        status: "active",
        qualityPreference: "4K",
        storageDirectoryId: SEASON_DIR,
        totalEpisodes: 52,
        latestAiredEpisode: 52,
        latestAiredSource: "metadata",
      } as never),
      workflowRun: {
        id: "run_s4_add52",
        kind: "type3_monitor",
        status: "partial",
        trackedSeasonId: SEASON_ID,
        startedAt: "2026-12-20T00:00:00.000Z",
        finishedAt: "2026-12-20T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: SEASON_ID,
        seasonNumber: 4,
        totalEpisodes: 52,
        latestAiredEpisode: 52,
      }).map((ep) => ({
        ...ep,
        title: ep.episodeCode === "S04E52" ? "第7期花絮特辑" : ep.title,
        obtained: ep.episodeCode === "S04E52",
        verifiedFileIds: ep.episodeCode === "S04E52" ? ["x_bts_7"] : [],
      })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: SEASON_ID,
        episodeCode: "S04E52",
        storageId: "cs_quark",
        fileIds: ["x_bts_7"],
        sizeBytes: 600_000_000,
        quality: "4K",
        runId: "run_s4_add52",
        recordedAt: "2026-12-20T00:01:00.000Z",
      },
    ]);
    const ctx = makeCtx(repo);
    const items = await listSeasonEpisodes(repo, ctx, token);
    // The extra is merged into official E52 and no longer listed separately → no duplicate.
    expect(items.some((i) => i.Name === "花絮特辑｜第07期")).toBe(false);
    expect(items.filter((i) => i.Id === "ep_tv_231620_4_52")).toHaveLength(1);
  });

  it("season ChildCount ignores extras (not counted as official episodes)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { token } = await seedS4(repo);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, "virtual_emby_variety_extras_seasons", JSON.stringify([SEASON_ID]));
    const ctx = makeCtx(repo);
    const res = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items", { token, query: { ParentId: "tv_231620" } }),
      ctx,
    );
    if (res.kind !== "json") throw new Error(`unexpected ${res.kind}`);
    const items = (res.body as { Items: Array<{ Id: string; ChildCount?: number }> }).Items;
    const season = items.find((i) => i.Id === "sea_tv_231620_4")!;
    expect(season.ChildCount).toBe(25);
  });
});
