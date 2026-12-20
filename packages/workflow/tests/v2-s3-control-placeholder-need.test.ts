import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { runType3MonitoringV2AndPersist } from "../src/runner-v2.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import {
  DEFAULT_ACCOUNT_ID,
  createEpisodeStates,
  ensureVirtualEmbyToken,
  handleVirtualEmbyRequest,
  hashPassword,
  setVirtualEmbyEnabled,
  type EpisodeState,
  type MediaTitle,
  type TrackedSeason,
  type VirtualEmbyContext,
} from "../src/index.js";
import type { ResourceProvider } from "../src/ports.js";

/**
 * CN-01 CONTROL — 第 3 季 as the untouched neighbour.
 *
 * S4 (the only whitelisted season) uses 加更/花絮 extras + placeholder skipping. S3 has the
 * SAME shape of TMDB holes (E34–E47 placeholders, sparse numbering 60–72) but must NOT be
 * affected: patrol need, episode list and playback stay exactly as before.
 */

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

const SEASON_ID = "tmdb_tv_999620_s3";
const TMDB_ID = 999620;

const title = {
  id: "tmdb_tv_999620",
  tmdbId: TMDB_ID,
  type: "tv",
  title: "现在就出发",
  originalTitle: "现在就出发",
  year: 2023,
  aliases: [],
} as unknown as MediaTitle;

const season = {
  id: SEASON_ID,
  mediaTitleId: "tmdb_tv_999620",
  seasonNumber: 3,
  status: "active",
  qualityPreference: "4K",
  storageDirectoryId: "qk_s3",
  totalEpisodes: 47,
  latestAiredEpisode: 47,
  latestAiredSource: "metadata",
} as unknown as TrackedSeason;

function emptyProvider(): ResourceProvider {
  return {
    search: async ({ keyword }) => ({
      id: "snap_empty",
      provider: "pansou",
      keyword,
      candidates: [],
      createdAt: "2026-12-19T00:00:00.000Z",
    }),
  };
}

function capturingModel(prompts: string[]) {
  let i = 0;
  return new MockLanguageModelV3({
    doGenerate: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      i += 1;
      if (i === 1) {
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "c1",
              toolName: "reportNoCoverage",
              input: JSON.stringify({ reason: "no candidates" }),
            },
          ],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
          usage: USAGE,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text" as const, text: "done" }],
        finishReason: { unified: "stop" as const, raw: "stop" as const },
        usage: USAGE,
        warnings: [],
      };
    },
  });
}

const OBTAINED = new Set(Array.from({ length: 20 }, (_, i) => `S03E${String(i + 1).padStart(2, "0")}`));

/** S3 production shape: 47 rows, generic titles, null airDates, E01–E20 obtained. */
function s3Episodes(): EpisodeState[] {
  return createEpisodeStates({
    trackedSeasonId: SEASON_ID,
    seasonNumber: 3,
    totalEpisodes: 47,
    latestAiredEpisode: 47,
  }).map((ep) => ({
    ...ep,
    obtained: OBTAINED.has(ep.episodeCode),
    verifiedFileIds: OBTAINED.has(ep.episodeCode) ? [`qk_${ep.episodeCode}`] : [],
  }));
}

/** Real TMDB S3: E01–E20 titled + dated, E34–E47 bare `第 N 集` placeholders,
 *  sparse numbering continues 60–72 (outside the aired cursor 47). */
async function seedTmdbS3(repo: InMemoryWorkflowRepository): Promise<void> {
  const numbers = [
    ...Array.from({ length: 20 }, (_, i) => i + 1),
    ...Array.from({ length: 14 }, (_, i) => 34 + i),
    ...Array.from({ length: 13 }, (_, i) => 60 + i),
  ];
  await repo.upsertTmdbEnrichment({
    tmdbKind: "tv",
    tmdbId: TMDB_ID,
    seasonNumber: 3,
    seasonData: {
      seasonNumber: 3,
      name: "第 3 季",
      overview: "",
      airDate: null,
      posterPath: null,
      episodes: numbers.map((n) => {
        if (n <= 20) {
          return {
            episodeNumber: n,
            name: `第${Math.ceil(n / 2)}期${n % 2 === 1 ? "上" : "下"}：正片`,
            overview: "",
            airDate: "2025-12-01",
            runtimeMinutes: null,
            stillPath: null,
            voteAverage: null,
          };
        }
        return {
          episodeNumber: n,
          name: `第 ${n} 集`,
          overview: "",
          airDate: null,
          runtimeMinutes: null,
          stillPath: null,
          voteAverage: null,
        };
      }),
    },
    fetchedAt: "2026-12-19T00:00:00.000Z",
  });
}

function needFromPrompt(prompt: string): string[] {
  const match = /Missing episodes[^:]*:\s*([^\n]*)/.exec(prompt);
  const raw = match?.[1] ?? "";
  return raw.match(/S\d{2}E\d{2,4}/g) ?? [];
}

async function runPatrol(repo: InMemoryWorkflowRepository): Promise<string[]> {
  const prompts: string[] = [];
  await runType3MonitoringV2AndPersist({
    title,
    season,
    episodes: s3Episodes(),
    categoryParentId: "tv_root",
    resourceProvider: emptyProvider(),
    storage: new FakeStorageExecutor(),
    model: capturingModel(prompts),
    repository: repo,
    workflowRun: { id: "run-t3-s3", startedAt: "2026-12-19T00:00:00.000Z", finishedAt: null },
  });
  expect(prompts.length).toBeGreaterThan(0);
  return needFromPrompt(prompts[0]!);
}

describe("CN-01 control — 第 3 季 is unaffected by the S4 extras / placeholder switch", () => {
  it("S4 whitelisted: the S3 patrol need is unchanged (27 = E21–E47, placeholders NOT skipped)", async () => {
    const repository = new InMemoryWorkflowRepository();
    await repository.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      "virtual_emby_variety_extras_seasons",
      JSON.stringify(["tmdb_tv_999620_s4"]),
    );
    await seedTmdbS3(repository);

    const missing = await runPatrol(repository);
    expect(missing).toHaveLength(27);
    expect(missing[0]).toBe("S03E21");
    expect(missing).toContain("S03E34"); // placeholder position — NOT skipped for S3
    expect(missing[missing.length - 1]).toBe("S03E47");
  });

  it("S3 list: no variety_extra items, no extra directory reads, official 20 episodes untouched", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.createAccount({
      id: DEFAULT_ACCOUNT_ID,
      username: "owner",
      passwordHash: await hashPassword("owner-pass"),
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
      payload: { cookie: "cookie" },
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    const codes = [...OBTAINED];
    await repo.saveWorkflowRunSnapshot({
      accountId: DEFAULT_ACCOUNT_ID,
      connectedStorageId: "cs_quark",
      title,
      season,
      workflowRun: {
        id: "run_s3_init",
        kind: "type2_init",
        status: "partial",
        trackedSeasonId: SEASON_ID,
        startedAt: "2026-11-01T00:00:00.000Z",
        finishedAt: "2026-11-01T00:05:00.000Z",
        auditEvents: [],
      },
      episodes: s3Episodes(),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.upsertEpisodeCopies(
      codes.map((episodeCode) => ({
        trackedSeasonId: SEASON_ID,
        episodeCode,
        storageId: "cs_quark",
        fileIds: [`qk_${episodeCode}`],
        sizeBytes: 4_000_000_000,
        quality: "4K",
        runId: "run_s3_init",
        recordedAt: "2026-11-01T00:05:00.000Z",
      })),
    );
    // Only S4 is whitelisted.
    await repo.setAccountSetting(
      DEFAULT_ACCOUNT_ID,
      "virtual_emby_variety_extras_seasons",
      JSON.stringify(["tmdb_tv_999620_s4"]),
    );
    await setVirtualEmbyEnabled(repo, true);
    const token = await ensureVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID);

    const listDirectoryTree = vi.fn(async () => [
      { providerFileId: "qk_S03E21", path: "现在就出发.第11期加更.mkv", sizeBytes: 1 },
      { providerFileId: "qk_S03E22", path: "现在就出发.第11期还有加更.mkv", sizeBytes: 1 },
      { providerFileId: "qk_S03E23", path: "现在就出发.第11期花絮特辑.mp4", sizeBytes: 1 },
    ]);
    const ctx: VirtualEmbyContext = {
      repository: repo,
      resolveDownloadLink: vi.fn(async () => ({
        url: "https://dl.quark.example/v.mkv",
        headers: { Cookie: "cookie" },
        supportsRedirect: false,
      })),
      listDirectoryTree,
    };

    const res = await handleVirtualEmbyRequest(
      {
        method: "GET",
        pathSegments: ["Items"],
        query: new URLSearchParams({ ParentId: "sea_tv_999620_3" }),
        headers: new Headers({ "X-Emby-Token": token }),
        origin: "http://192.168.1.10:3000",
      },
      ctx,
    );
    if (res.kind !== "json") throw new Error(`unexpected ${res.kind}`);
    const items = (res.body as { Items: Array<{ Id: string; IndexNumber: number; Name: string }> }).Items;
    expect(items).toHaveLength(20);
    expect(items.every((i) => i.IndexNumber <= 20)).toBe(true);
    expect(items.some((i) => i.Id.startsWith("vx_"))).toBe(false);
    // The whitelist is per season: S3's directory is never read for extras.
    expect(listDirectoryTree).not.toHaveBeenCalled();

    // Playback of an official S3 episode still resolves to its own file.
    const play = await handleVirtualEmbyRequest(
      {
        method: "GET",
        pathSegments: ["Videos", "ep_tv_999620_3_1", "stream"],
        query: new URLSearchParams(),
        headers: new Headers({ "X-Emby-Token": token }),
        origin: "http://192.168.1.10:3000",
      },
      ctx,
    );
    expect(play.kind).toBe("proxy");
  });
});
