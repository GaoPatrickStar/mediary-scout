import { describe, expect, it } from "vitest";
import { placeholderEpisodeNumbers, syncSeasonNeed } from "../src/acquisition-v2/sync-need.js";

/**
 * 应有(TMDB aired) vs 实有(DB obtained marks) = 缺什么. The sync is a PURE
 * computation over the DB marks — it NEVER scans 115 and NEVER parses filenames
 * (§1.11/§1.13/§7b). 实有 is what the agent marked via markObtained, recorded in
 * the DB; not a per-run file scan.
 */
describe("syncSeasonNeed — 应有 vs 实有(DB marks) = 缺什么 (no 115 scan, no parser)", () => {
  it("CN-01: TMDB placeholder positions are neither missing nor obtained (现在就出发 S4 E21–E42)", () => {
    const placeholders = Array.from({ length: 22 }, (_, i) => 21 + i);
    const obtained = [
      ...Array.from({ length: 20 }, (_, i) => `S04E${String(i + 1).padStart(2, "0")}`),
      "S04E47", "S04E48", "S04E49", "S04E50", "S04E51",
    ];
    const result = syncSeasonNeed({
      seasons: [{ seasonNumber: 4, latestAiredEpisode: 50, placeholderEpisodes: placeholders }],
      obtained,
    });
    // Only the 4 real gaps remain (E43–E46 花絮特辑 with a real title but no file).
    expect(result.missing).toEqual(["S04E43", "S04E44", "S04E45", "S04E46"]);
    // Placeholders are NOT reported as obtained either — they simply stay unresolved.
    expect(result.obtained.some((code) => ["S04E21", "S04E42"].includes(code))).toBe(false);
    // Provider-ahead still detected (E51 is beyond the aired cursor 50).
    expect(result.providerAhead).toEqual(["S04E51"]);
  });

  it("CN-01: without placeholderEpisodes the need is exactly as before (other seasons unchanged)", () => {
    const result = syncSeasonNeed({
      seasons: [{ seasonNumber: 4, latestAiredEpisode: 25 }],
      obtained: ["S04E01"],
    });
    expect(result.missing).toHaveLength(24);
    expect(result.missing[0]).toBe("S04E02");
  });

  it("placeholderEpisodeNumbers: generic `Episode N`/`第 N 集` with no air date only", () => {
    const numbers = placeholderEpisodeNumbers([
      { episodeCode: "S04E20", title: "第10期下：我和春城有个约会", airDate: "2026-12-13" },
      { episodeCode: "S04E21", title: "Episode 21", airDate: null },
      { episodeCode: "S04E22", title: "第 22 集", airDate: null },
      { episodeCode: "S04E43", title: "第1期花絮特辑", airDate: null },
      { episodeCode: "S04E44", title: "Episode 44", airDate: "2026-12-20" },
    ]);
    expect(numbers).toEqual([21, 22]);
  });

  it("missing = aired episodes not in the DB obtained marks", () => {
    const result = syncSeasonNeed({
      seasons: [{ seasonNumber: 1, latestAiredEpisode: 5 }],
      obtained: ["S01E01", "S01E02", "S01E03"],
    });
    expect(result.missing).toEqual(["S01E04", "S01E05"]);
    expect(result.obtained).toEqual(["S01E01", "S01E02", "S01E03"]);
  });

  it("computes a CROSS-SEASON missing set (need can span seasons)", () => {
    const result = syncSeasonNeed({
      seasons: [
        { seasonNumber: 1, latestAiredEpisode: 2 },
        { seasonNumber: 2, latestAiredEpisode: 3 },
      ],
      obtained: ["S01E01", "S01E02", "S02E01"], // season 1 complete, season 2 partial
    });
    expect(result.missing).toEqual(["S02E02", "S02E03"]); // only season 2's gap
  });

  it("unaired episodes are NOT missing; DB marks beyond the aired cursor are provider-ahead", () => {
    const result = syncSeasonNeed({
      seasons: [{ seasonNumber: 1, latestAiredEpisode: 2 }],
      obtained: ["S01E01", "S01E02", "S01E03"], // E03 marked but TMDB says only E02 aired
    });
    expect(result.missing).toEqual([]);
    expect(result.providerAhead).toEqual(["S01E03"]);
  });

  it("实有 is PURELY the DB marks — empty marks ⇒ every aired episode is missing (no disk fallback)", () => {
    const result = syncSeasonNeed({
      seasons: [{ seasonNumber: 1, latestAiredEpisode: 3 }],
      obtained: [],
    });
    expect(result.missing).toEqual(["S01E01", "S01E02", "S01E03"]);
    expect(result.obtained).toEqual([]);
  });
});
