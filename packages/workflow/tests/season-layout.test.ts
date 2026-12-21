import { describe, expect, it } from "vitest";
import {
  clampSeasonToLayout,
  inertEpisodeNumbers,
  seasonLayoutOverride,
  seasonLayoutOverrideKeys,
  tmdbIdFromMediaTitleId,
} from "../src/acquisition-v2/season-layout.js";
import { syncSeasonAgainstMetadata } from "../src/season-sync.js";
import { createEpisodeStates, episodeCode } from "../src/domain.js";
import type { EpisodeState, TrackedSeason } from "../src/domain.js";

/**
 * 手写季布局映射（season-layout.ts）：现在就出发 S3/S4 的 TMDB 占位集把季撑到 47/51 集，
 * 真实正片只有 E01–E20。映射让 total/aired 收回到 20，于是：
 *   - need 不再把占位集当缺集；
 *   - fullyObtained 有可能成立 → 季能毕业成 completed；
 *   - 未登记的季行为完全不变。
 */

function season(overrides: Partial<TrackedSeason> = {}): TrackedSeason {
  return {
    id: "tmdb_tv_231620_s4",
    mediaTitleId: "tmdb_tv_231620",
    seasonNumber: 4,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "dir",
    totalEpisodes: 51,
    latestAiredEpisode: 50,
    latestAiredSource: "metadata",
    ...overrides,
  };
}

describe("seasonLayoutOverride", () => {
  it("registers 现在就出发 S3 and S4 at 20 official episodes", () => {
    expect(seasonLayoutOverride(231620, 3)?.officialEpisodeCount).toBe(20);
    expect(seasonLayoutOverride(231620, 4)?.officialEpisodeCount).toBe(20);
    expect(seasonLayoutOverrideKeys()).toEqual([
      "112732_s2",
      "112732_s3",
      "112732_s4",
      "112732_s5",
      "112732_s6",
      "231620_s3",
      "231620_s4",
      "45279_s6",
    ]);
  });

  it("returns undefined for un-mapped seasons and bad input", () => {
    expect(seasonLayoutOverride(231620, 1)).toBeUndefined();
    expect(seasonLayoutOverride(1429, 4)).toBeUndefined();
    expect(seasonLayoutOverride(undefined, 4)).toBeUndefined();
    expect(seasonLayoutOverride(231620, 0)).toBeUndefined();
  });

  it("parses the TMDB id out of a media title id", () => {
    expect(tmdbIdFromMediaTitleId("tmdb_tv_231620")).toBe(231620);
    expect(tmdbIdFromMediaTitleId("tmdb_anime_67063")).toBe(67063);
    expect(tmdbIdFromMediaTitleId("tmdb_tv_231620_s4")).toBeUndefined();
    expect(tmdbIdFromMediaTitleId("movie_1")).toBeUndefined();
  });
});

describe("clampSeasonToLayout", () => {
  it("clamps a padded season to the official count", () => {
    const res = clampSeasonToLayout({
      mediaTitleId: "tmdb_tv_231620",
      seasonNumber: 4,
      totalEpisodes: 51,
      latestAiredEpisode: 50,
    });
    expect(res).toMatchObject({
      totalEpisodes: 20,
      latestAiredEpisode: 20,
      clamped: true,
      hasOverride: true,
    });
  });

  it("never raises a season below the override (no padding added)", () => {
    const res = clampSeasonToLayout({
      tmdbId: 231620,
      seasonNumber: 3,
      totalEpisodes: 12,
      latestAiredEpisode: 10,
    });
    expect(res.totalEpisodes).toBe(12);
    expect(res.latestAiredEpisode).toBe(10);
    expect(res.clamped).toBe(false);
    expect(res.hasOverride).toBe(true);
  });

  it("is a no-op for un-mapped seasons", () => {
    const res = clampSeasonToLayout({
      mediaTitleId: "tmdb_tv_1429",
      seasonNumber: 4,
      totalEpisodes: 28,
      latestAiredEpisode: 28,
    });
    expect(res).toMatchObject({ totalEpisodes: 28, latestAiredEpisode: 28, clamped: false, hasOverride: false });
  });

  it("lists the inert (placeholder) slot numbers a padded season carries", () => {
    expect(
      inertEpisodeNumbers({ mediaTitleId: "tmdb_tv_231620", seasonNumber: 4, totalEpisodes: 51 }),
    ).toHaveLength(31);
    expect(
      inertEpisodeNumbers({ mediaTitleId: "tmdb_tv_1429", seasonNumber: 4, totalEpisodes: 28 }),
    ).toEqual([]);
  });
});

describe("syncSeasonAgainstMetadata + season layout", () => {
  it("heals a padded 51/50 season back to 20 and drops the placeholder tail", () => {
    const s = season();
    const obtained = Array.from({ length: 20 }, (_, i) => episodeCode(4, i + 1));
    const episodes: EpisodeState[] = createEpisodeStates({
      trackedSeasonId: s.id,
      seasonNumber: 4,
      totalEpisodes: 51,
      latestAiredEpisode: 50,
    }).map((ep) => ({ ...ep, obtained: obtained.includes(ep.episodeCode) }));

    const result = syncSeasonAgainstMetadata({
      season: s,
      episodes,
      latestAiredEpisode: 50,
      totalEpisodes: 51,
    });

    expect(result.changed).toBe(true);
    expect(result.season.totalEpisodes).toBe(20);
    expect(result.season.latestAiredEpisode).toBe(20);
    expect(result.episodes).toHaveLength(20);
    // Every remaining row is a real aired episode that is obtained.
    expect(result.episodes.every((e) => e.obtained)).toBe(true);
    expect(result.episodes.some((e) => e.episodeCode === "S04E21")).toBe(false);
  });

  it("keeps real gaps inside the official range (E13 missing stays aired+missing)", () => {
    const s = season({ totalEpisodes: 20, latestAiredEpisode: 20 });
    const occurred = Array.from({ length: 20 }, (_, i) => episodeCode(4, i + 1)).filter(
      (c) => c !== "S04E13",
    );
    const episodes: EpisodeState[] = createEpisodeStates({
      trackedSeasonId: s.id,
      seasonNumber: 4,
      totalEpisodes: 20,
      latestAiredEpisode: 20,
    }).map((ep) => ({ ...ep, obtained: occurred.includes(ep.episodeCode) }));

    const result = syncSeasonAgainstMetadata({ season: s, episodes, latestAiredEpisode: 20, totalEpisodes: 20 });
    const e13 = result.episodes.find((e) => e.episodeCode === "S04E13");
    expect(e13).toMatchObject({ airStatus: "aired", obtained: false });
    expect(result.season.totalEpisodes).toBe(20);
  });

  it("leaves un-mapped seasons on the legacy max() behaviour", () => {
    const s = season({ id: "tmdb_tv_1429_s4", mediaTitleId: "tmdb_tv_1429", totalEpisodes: 28, latestAiredEpisode: 28 });
    const episodes = createEpisodeStates({
      trackedSeasonId: s.id,
      seasonNumber: 4,
      totalEpisodes: 28,
      latestAiredEpisode: 28,
    });
    const result = syncSeasonAgainstMetadata({
      season: s,
      episodes,
      latestAiredEpisode: 28,
      totalEpisodes: 30,
    });
    expect(result.season.totalEpisodes).toBe(30);
    expect(result.season.latestAiredEpisode).toBe(28);
  });
});
