import { describe, expect, it } from "vitest";
import {
  createEpisodeStates,
  episodeCode,
  prepareTrackingTarget,
  syncSeasonAgainstMetadata,
  TmdbMetadataProvider,
  type TrackedSeason,
} from "../src/index.js";
import { seasonLayoutOverride } from "../src/acquisition-v2/season-layout.js";

describe("concluded-season trailing placeholder auto-trim", () => {
  it("auto-trims undated trailing placeholder episodes on a concluded season (>90 days old)", async () => {
    const provider = new TmdbMetadataProvider({
      readToken: "token",
      fetchJson: async (url) => {
        if (url.includes("/tv/999001?")) {
          return {
            id: 999001,
            name: "测试综艺",
            original_name: "测试综艺",
            first_air_date: "2024-01-01",
            status: "Returning Series",
            number_of_episodes: 36,
            overview: "",
            poster_path: null,
            backdrop_path: null,
            last_episode_to_air: { season_number: 2, episode_number: 24 },
            next_episode_to_air: null,
            seasons: [
              { season_number: 1, episode_count: 20 },
              { season_number: 2, episode_count: 36 },
            ],
          };
        }
        if (url.includes("/tv/999001/season/2?")) {
          return {
            season_number: 2,
            episodes: [
              ...Array.from({ length: 24 }, (_, i) => ({
                episode_number: i + 1,
                air_date: new Date(Date.UTC(2026, 3, 1 + i * 3)).toISOString().slice(0, 10),
                name: `第${i + 1}期`,
              })),
              ...Array.from({ length: 12 }, (_, i) => ({
                episode_number: 25 + i,
                air_date: null,
                name: `第 ${25 + i} 集`,
              })),
            ],
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const target = await prepareTrackingTarget({
      tmdbId: 999001,
      mediaType: "tv",
      seasonNumber: 2,
      qualityPreference: "4K",
      metadataProvider: provider,
      now: new Date("2026-12-21T00:00:00Z"),
    });

    expect(target.season.totalEpisodes).toBe(24);
    expect(target.season.latestAiredEpisode).toBe(24);
    expect(target.totalTrimmed).toBe(true);
  });

  it("auto-trims undated trailing episode on an Ended show even when named (like 秦时明月 S6E26)", async () => {
    const provider = new TmdbMetadataProvider({
      readToken: "token",
      fetchJson: async (url) => {
        if (url.includes("/tv/999002?")) {
          return {
            id: 999002,
            name: "已完结老番",
            original_name: "已完结老番",
            first_air_date: "2020-01-01",
            status: "Ended",
            number_of_episodes: 26,
            overview: "",
            poster_path: null,
            backdrop_path: null,
            last_episode_to_air: { season_number: 1, episode_number: 25 },
            next_episode_to_air: null,
            seasons: [{ season_number: 1, episode_count: 26 }],
          };
        }
        if (url.includes("/tv/999002/season/1?")) {
          return {
            season_number: 1,
            episodes: [
              ...Array.from({ length: 25 }, (_, i) => ({
                episode_number: i + 1,
                air_date: "2021-03-11",
                name: `第${i + 1}集`,
              })),
              { episode_number: 26, air_date: null, name: "自作自受" },
            ],
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const target = await prepareTrackingTarget({
      tmdbId: 999002,
      mediaType: "tv",
      seasonNumber: 1,
      qualityPreference: "4K",
      metadataProvider: provider,
      now: new Date("2026-12-21T00:00:00Z"),
    });

    expect(target.season.totalEpisodes).toBe(25);
    expect(target.season.latestAiredEpisode).toBe(25);
    expect(target.totalTrimmed).toBe(true);
  });

  it("does NOT trim an actively airing show whose trailing episodes have scheduled future dates", async () => {
    const provider = new TmdbMetadataProvider({
      readToken: "token",
      fetchJson: async (url) => {
        if (url.includes("/tv/999003?")) {
          return {
            id: 999003,
            name: "热播连载",
            original_name: "热播连载",
            first_air_date: "2026-01-01",
            status: "Returning Series",
            number_of_episodes: 10,
            overview: "",
            poster_path: null,
            backdrop_path: null,
            last_episode_to_air: { season_number: 1, episode_number: 4 },
            next_episode_to_air: { season_number: 1, episode_number: 5 },
            seasons: [{ season_number: 1, episode_count: 10 }],
          };
        }
        if (url.includes("/tv/999003/season/1?")) {
          return {
            season_number: 1,
            episodes: [
              { episode_number: 1, air_date: "2026-12-01", name: "第1集" },
              { episode_number: 2, air_date: "2026-12-08", name: "第2集" },
              { episode_number: 3, air_date: "2026-12-15", name: "第3集" },
              { episode_number: 4, air_date: "2026-12-20", name: "第4集" },
              ...Array.from({ length: 6 }, (_, i) => ({
                episode_number: 5 + i,
                air_date: null,
                name: `第 ${5 + i} 集`,
              })),
            ],
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const target = await prepareTrackingTarget({
      tmdbId: 999003,
      mediaType: "tv",
      seasonNumber: 1,
      qualityPreference: "4K",
      metadataProvider: provider,
      now: new Date("2026-12-21T00:00:00Z"),
    });

    expect(target.season.totalEpisodes).toBe(10);
    expect(target.totalTrimmed).toBeUndefined();
  });

  it("syncSeasonAgainstMetadata shrinks inflated total when allowTotalShrink=true (respecting highestObtained)", () => {
    const s: TrackedSeason = {
      id: "tmdb_tv_999001_s2",
      mediaTitleId: "tmdb_tv_999001",
      seasonNumber: 2,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "dir",
      totalEpisodes: 36,
      latestAiredEpisode: 24,
      latestAiredSource: "metadata",
    };
    const eps = createEpisodeStates({
      trackedSeasonId: s.id,
      seasonNumber: 2,
      totalEpisodes: 36,
      latestAiredEpisode: 24,
    }).map((e, i) => ({ ...e, obtained: i < 24 }));

    const synced = syncSeasonAgainstMetadata({
      season: s,
      episodes: eps,
      latestAiredEpisode: 24,
      totalEpisodes: 24,
      allowTotalShrink: true,
    });
    expect(synced.changed).toBe(true);
    expect(synced.season.totalEpisodes).toBe(24);
    expect(synced.episodes).toHaveLength(24);
    expect(synced.episodes.every((e) => e.obtained)).toBe(true);
    expect(synced.episodes.find((e) => e.episodeCode === episodeCode(2, 24))?.obtained).toBe(true);
  });

  it("registers layout overrides for 哈哈哈哈哈 S2/S3/S4/S6 and 秦时明月 S6", () => {
    expect(seasonLayoutOverride(112732, 2)?.officialEpisodeCount).toBe(23);
    expect(seasonLayoutOverride(112732, 3)?.officialEpisodeCount).toBe(25);
    expect(seasonLayoutOverride(112732, 4)?.officialEpisodeCount).toBe(25);
    expect(seasonLayoutOverride(112732, 6)?.officialEpisodeCount).toBe(24);
    expect(seasonLayoutOverride(45279, 6)?.officialEpisodeCount).toBe(25);
  });
});
