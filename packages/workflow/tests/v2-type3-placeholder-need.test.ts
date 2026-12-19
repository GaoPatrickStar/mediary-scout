import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { runType3MonitoringV2AndPersist } from "../src/runner-v2.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import {
  DEFAULT_ACCOUNT_ID,
  createEpisodeStates,
  type EpisodeState,
  type MediaTitle,
  type TrackedSeason,
} from "../src/domain.js";
import type { ResourceProvider } from "../src/ports.js";
import { placeholderEpisodeNumbers } from "../src/acquisition-v2/sync-need.js";

/**
 * CN-01 P1 — the type3 PATROL path must skip TMDB placeholder positions (现在就出发 S4
 * E21–E42) and nothing else.
 *
 * ⚠️ The fixture mirrors PRODUCTION `episode_states`: every row has a generic title
 * (`Episode N`) and a null airDate — real episode names live ONLY in
 * `tmdb_enrichment_cache`. Judging placeholders from episode_states marks the whole
 * season and zeroes the need (that was the round-4 defect), so these tests seed TMDB and
 * keep episode_states generic on purpose.
 */

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

const SEASON_ID = "tmdb_tv_231620_s4";
const TMDB_ID = 231620;

const title = {
  id: "tmdb_tv_231620",
  tmdbId: TMDB_ID,
  type: "tv",
  title: "现在就出发",
  originalTitle: "现在就出发",
  year: 2023,
  aliases: [],
} as unknown as MediaTitle;

const season = {
  id: SEASON_ID,
  mediaTitleId: "tmdb_tv_231620",
  seasonNumber: 4,
  status: "active",
  qualityPreference: "4K",
  storageDirectoryId: "qk_s4",
  totalEpisodes: 51,
  latestAiredEpisode: 50,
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

const workflowRun = { id: "run-t3", startedAt: "2026-12-19T00:00:00.000Z", finishedAt: null };

const OBTAINED = new Set([
  ...Array.from({ length: 20 }, (_, i) => `S04E${String(i + 1).padStart(2, "0")}`),
  "S04E47", "S04E48", "S04E49", "S04E50", "S04E51",
]);

/** Production shape: 51 rows, generic `Episode N` titles, null airDates, 25 obtained. */
function productionEpisodes(): EpisodeState[] {
  return createEpisodeStates({
    trackedSeasonId: SEASON_ID,
    seasonNumber: 4,
    totalEpisodes: 51,
    latestAiredEpisode: 50,
  }).map((ep) => ({
    ...ep,
    obtained: OBTAINED.has(ep.episodeCode),
    verifiedFileIds: OBTAINED.has(ep.episodeCode) ? [`qk_${ep.episodeCode}`] : [],
  }));
}

/** Real TMDB season 4: E01–E20 titled + dated, E21–E42 bare `第 N 集` placeholders,
 *  E43–E51 花絮特辑 with real names (so they are never placeholders). */
async function seedTmdbSeason(repo: InMemoryWorkflowRepository): Promise<void> {
  await repo.upsertTmdbEnrichment({
    tmdbKind: "tv",
    tmdbId: TMDB_ID,
    seasonNumber: 4,
    seasonData: {
      seasonNumber: 4,
      name: "第 4 季",
      overview: "",
      airDate: null,
      posterPath: null,
      episodes: Array.from({ length: 51 }, (_, i) => {
        const n = i + 1;
        if (n <= 20) {
          return {
            episodeNumber: n,
            name: `第${Math.ceil(n / 2)}期${n % 2 === 1 ? "上" : "下"}：正片`,
            overview: "",
            airDate: "2026-12-01",
            runtimeMinutes: null,
            stillPath: null,
            voteAverage: null,
          };
        }
        if (n <= 42) {
          return {
            episodeNumber: n,
            name: `第 ${n} 集`,
            overview: "",
            airDate: null,
            runtimeMinutes: null,
            stillPath: null,
            voteAverage: null,
          };
        }
        return {
          episodeNumber: n,
          name: `第${n - 42}期花絮特辑`,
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

/** Episode codes listed in the "Missing episodes …" line of the agent prompt. */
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
    episodes: productionEpisodes(),
    categoryParentId: "tv_root",
    resourceProvider: emptyProvider(),
    storage: new FakeStorageExecutor(),
    model: capturingModel(prompts),
    repository: repo,
    workflowRun,
  });
  expect(prompts.length).toBeGreaterThan(0);
  return needFromPrompt(prompts[0]!);
}

async function whitelistSeason(repo: InMemoryWorkflowRepository): Promise<void> {
  await repo.setAccountSetting(
    DEFAULT_ACCOUNT_ID,
    "virtual_emby_variety_extras_seasons",
    JSON.stringify([SEASON_ID]),
  );
}

describe("CN-01 P1 — type3 patrol skips TMDB placeholder episodes when the season is whitelisted", () => {
  it("whitelist + TMDB season cache: need is exactly E43–E46 (22 placeholders skipped)", async () => {
    const repository = new InMemoryWorkflowRepository();
    await whitelistSeason(repository);
    await seedTmdbSeason(repository);

    const missing = await runPatrol(repository);
    // Exactly the four real 花絮特辑 gaps; E21–E42 placeholders are gone, E47–E51 obtained.
    expect(missing).toEqual(["S04E43", "S04E44", "S04E45", "S04E46"]);
  });

  it("episode_states titles are generic in production → they must NOT drive the decision", async () => {
    const repository = new InMemoryWorkflowRepository();
    await whitelistSeason(repository);
    await seedTmdbSeason(repository);
    // The fixture really is the production shape.
    const episodes = productionEpisodes();
    expect(episodes.every((ep) => /^Episode \d+$/.test(ep.title))).toBe(true);
    expect(episodes.every((ep) => ep.airDate === null)).toBe(true);

    const missing = await runPatrol(repository);
    // If episode_states had been used, all 51 would be "placeholders" and missing would be 0.
    expect(missing).toHaveLength(4);
    expect(missing).not.toContain("S04E01");
  });

  it("guard: judging placeholders from episode_states would mark the WHOLE season (51) — never do that", () => {
    // This is why varietyPlaceholderOption reads the TMDB season cache only.
    expect(placeholderEpisodeNumbers(productionEpisodes())).toHaveLength(51);
  });

  it("whitelist hit but NO TMDB season cache → no placeholders, need unchanged (26 = E21–E46)", async () => {
    const repository = new InMemoryWorkflowRepository();
    await whitelistSeason(repository);

    const missing = await runPatrol(repository);
    expect(missing).toHaveLength(26);
    expect(missing).toContain("S04E21");
    expect(missing).toContain("S04E46");
    expect(missing).not.toContain("S04E47"); // obtained
  });

  it("no whitelist (default): the patrol need still includes E21–E46 (behaviour unchanged)", async () => {
    const repository = new InMemoryWorkflowRepository();
    await seedTmdbSeason(repository);

    const missing = await runPatrol(repository);
    expect(missing).toHaveLength(26);
    expect(missing).toContain("S04E21");
    expect(missing).toContain("S04E46");
    expect(missing).not.toContain("S04E47");
  });

  it("whitelisted season whose TMDB cache names every episode → nothing is skipped", async () => {
    const repository = new InMemoryWorkflowRepository();
    await whitelistSeason(repository);
    await repository.upsertTmdbEnrichment({
      tmdbKind: "tv",
      tmdbId: TMDB_ID,
      seasonNumber: 4,
      seasonData: {
        seasonNumber: 4,
        name: "第 4 季",
        overview: "",
        airDate: null,
        posterPath: null,
        episodes: Array.from({ length: 51 }, (_, i) => ({
          episodeNumber: i + 1,
          name: `第${Math.ceil((i + 1) / 2)}期${(i + 1) % 2 === 1 ? "上" : "下"}`,
          overview: "",
          airDate: "2026-12-01",
          runtimeMinutes: null,
          stillPath: null,
          voteAverage: null,
        })),
      },
      fetchedAt: "2026-12-19T00:00:00.000Z",
    } as never);

    const missing = await runPatrol(repository);
    expect(missing).toHaveLength(26);
    expect(missing).toContain("S04E21");
  });
});
