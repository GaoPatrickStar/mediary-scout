import { createEpisodeStates, episodeNumberFromCode } from "./domain.js";
import type { EpisodeState, TrackedSeason } from "./domain.js";
import { clampSeasonToLayout } from "./acquisition-v2/season-layout.js";

/**
 * Re-sync a tracked season against fresh TMDB metadata — the GUI equivalent of
 * the original skill's Type 3 `db.sync_all(tmdb)`. Without this, a season's
 * `latestAiredEpisode` is frozen at tracking time and the sweep can never
 * discover episodes that aired AFTER tracking began.
 *
 * Rules:
 * - `totalEpisodes` only ever advances (max). `latestAiredEpisode` follows fresh
 *   TMDB metadata in both directions so a bad read (including the old future-date
 *   bug) can heal; the floor keeps obtained episodes aired and is capped by the
 *   stored count, so it never raises the count and provider-ahead episodes remain
 *   reported as ahead.
 * - Newly-aired episodes surface as aired-but-not-obtained (real gaps the
 *   sweep will then acquire); a higher total grows the episode list.
 * - Already-obtained episodes keep their obtained flag and verified files.
 * - `status` is intentionally left untouched: episodes still need acquiring,
 *   so the season must stay in whatever lifecycle state it was — only the
 *   finale (all obtained) graduates it to completed.
 */
export function syncSeasonAgainstMetadata(input: {
  season: TrackedSeason;
  episodes: EpisodeState[];
  latestAiredEpisode: number;
  totalEpisodes: number;
  /** When true, TMDB itself trimmed trailing undated placeholders on a concluded season,
   *  so `totalEpisodes` may shrink down to the concluded count (never below highest obtained). */
  allowTotalShrink?: boolean;
}): { season: TrackedSeason; episodes: EpisodeState[]; changed: boolean } {
  // 手写季布局（season-layout.ts）：TMDB 用占位集把综艺季撑到 47/51 集的季（现在就出发
  // S3/S4），正片只有 20 集。布局表里的季**强制**收回到正片集数（不是 max），否则
  // TMDB 的占位空壳会一直把 totalEpisodes 顶在 51、把 latestAiredEpisode 顶在 50，
  // 于是一整季"缺 26 集"、永远追更中。未登记的季完全不受影响。
  const layout = clampSeasonToLayout({
    mediaTitleId: input.season.mediaTitleId,
    seasonNumber: input.season.seasonNumber,
    totalEpisodes: input.totalEpisodes,
    latestAiredEpisode: input.latestAiredEpisode,
  });
  const highestObtained = Math.max(
    0,
    ...input.episodes
      .filter((episode) => episode.obtained)
      .map((episode) => episodeNumberFromCode(episode.episodeCode)),
  );
  const newTotal = layout.hasOverride
    ? layout.totalEpisodes
    : input.allowTotalShrink
      ? Math.max(layout.totalEpisodes, highestObtained)
      : Math.max(input.season.totalEpisodes, input.totalEpisodes);
  const newLatest = Math.min(
    newTotal,
    Math.max(layout.latestAiredEpisode, Math.min(input.season.latestAiredEpisode, highestObtained)),
  );
  const changed = newTotal !== input.season.totalEpisodes || newLatest !== input.season.latestAiredEpisode;
  if (!changed) {
    return { season: input.season, episodes: input.episodes, changed: false };
  }

  const season: TrackedSeason = { ...input.season, totalEpisodes: newTotal, latestAiredEpisode: newLatest };
  const baseline = createEpisodeStates({
    trackedSeasonId: input.season.id,
    seasonNumber: input.season.seasonNumber,
    totalEpisodes: newTotal,
    latestAiredEpisode: newLatest,
  });
  const oldByCode = new Map(input.episodes.map((episode) => [episode.episodeCode, episode]));
  const merged: EpisodeState[] = baseline.map((base) => {
    const old = oldByCode.get(base.episodeCode);
    if (old === undefined) {
      return base;
    }
    if (old.obtained) {
      return {
        ...base,
        obtained: true,
        verifiedFileIds: old.verifiedFileIds,
        metadataStatus: old.metadataStatus,
        airDate: old.airDate,
        title: old.title,
      };
    }
    return { ...base, airDate: old.airDate, title: old.title };
  });

  // Preserve obtained provider-ahead episodes that sit beyond the (new) total.
  // NOT for a layout-mapped season: its slots past `officialEpisodeCount` are
  // placeholder padding (TMDB 把花絮/加更挂成集号), keeping them would re-inflate
  // the season the override just clamped.
  if (!layout.hasOverride) {
    const mergedCodes = new Set(merged.map((episode) => episode.episodeCode));
    for (const old of input.episodes) {
      if (!mergedCodes.has(old.episodeCode) && old.obtained) {
        merged.push(old);
      }
    }
  }

  return { season, episodes: merged, changed: true };
}
