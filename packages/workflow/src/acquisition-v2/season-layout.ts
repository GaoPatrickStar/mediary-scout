/**
 * 手写季布局（season layout）映射：给 TMDB 季数据被「占位集」污染的综艺季定一个真实分集数。
 *
 * 背景（2026-12-20）：
 *  - 《现在就出发》S3：TMDB 挂了 47 条（E01–E20 有标题有日期，E21–E47 及 E60–E72 是
 *    `第 N 集` 无日期的占位空壳）；TheTVDB / WeTV / 腾讯视频 / 豆瓣 都是「正片 20 集
 *    （第1–10期上、下）」，加更 / 花絮 / 先导属附加内容。
 *  - 《现在就出发》S4：TMDB 挂了 51 条（E01–E20 有标题，E21–E51 全是占位；`last_episode_to_air`
 *    = S04E20，2026-12-13 收官）；加更 / 花絮特辑 / 先导片被搬进 Season 0（special）。
 *
 * 不写这份映射的后果（实测）：`totalEpisodes=51` / `latestAiredEpisode=50` →
 *   ① 缺口计算把 26 个占位集当「已播未获取」，通知永远「🔴 缺集：E21…E46」；
 *   ② 季永远「追更中」，`fullyObtained` 要求 `latestAired >= total` → 永不满足；
 *   ③ 页面季合计显示 25/50/51，看图像是缺了一半。
 *
 * 映射的语义：`officialEpisodeCount` 之后的任何集位都是惰性位（占位，不搜、不算缺、
 * 不算已播）。正式的季同步/建季/桥接都在一个 choke point 里做 clamp（见
 * `applySeasonLayout`），所以全库读侧不用再逐处判占位。
 *
 * 只对表里明确列出的季生效 —— 其它季行为完全不变（既有的 CN-01 placeholder 过滤继续保留）。
 */

export interface SeasonLayoutOverride {
  /** 正片集数：1..officialEpisodeCount 是真正的集，之后全是占位/附加。 */
  officialEpisodeCount: number;
  /** 依据（写给人看，进日志/文档）。 */
  note: string;
  /** 核对日期（YYYY-MM-DD）。 */
  verifiedAt: string;
}

/** key = `${tmdbId}_s${seasonNumber}`。新增一份映射：核对完 TMDB/TheTVDB/播出平台的正片集数后填这里。 */
const SEASON_LAYOUT_OVERRIDES: Record<string, SeasonLayoutOverride> = {
  "231620_s3": {
    officialEpisodeCount: 20,
    note: "现在就出发 S3：第1–10期上/下共 20 集正片（TheTVDB/WeTV/豆瓣一致，2025-12-28 收官）；TMDB 的 E21–E47、E60–E72 是占位集；加更/花絮/先导属附加内容。",
    verifiedAt: "2026-12-20",
  },
  "112732_s2": {
    officialEpisodeCount: 23,
    note: "哈哈哈哈哈 S2：23 集有日期正片/先导（2022-01-30 收官）；TMDB 尾部 15 条无日期占位集。",
    verifiedAt: "2026-12-21",
  },
  "112732_s3": {
    officialEpisodeCount: 25,
    note: "哈哈哈哈哈 S3：25 集正片已收官（2023-05-19 收官，123 盘 25 集含先导/正片全齐）；TMDB 尾部无日期占位集到 E38。",
    verifiedAt: "2026-12-21",
  },
  "112732_s4": {
    officialEpisodeCount: 25,
    note: "哈哈哈哈哈 S4：25 集正片（2024-06-09 收官）；TMDB 尾部 E26–E46 为无日期占位集。",
    verifiedAt: "2026-12-21",
  },
  "112732_s5": {
    officialEpisodeCount: 24,
    note: "哈哈哈哈哈 S5：第1–12期上/下共 24 集正片（TMDB 最后有日期的一集 E24 第12期下·2025五哈毕业歌会，2025-06-29 收官）；TMDB 的 E25–E36 是无日期占位集。",
    verifiedAt: "2026-12-21",
  },
  "112732_s6": {
    officialEpisodeCount: 24,
    note: "哈哈哈哈哈 S6：第1–12期上/下共 24 集正片（2026-06-21 收官）；TMDB 尾部 E25–E36 为无日期占位集。",
    verifiedAt: "2026-12-21",
  },
  "45279_s6": {
    officialEpisodeCount: 25,
    note: "秦时明月 S6：TMDB 状态已 Ended，E25（2021-03-11）收官；E26 无播出日期占位不计入追更。",
    verifiedAt: "2026-12-21",
  },
  "231620_s4": {
    officialEpisodeCount: 20,
    note: "现在就出发 S4：第1–10期上/下共 20 集正片（TMDB last_episode_to_air=S04E20 / 2026-12-13 收官，TheTVDB 同）；TMDB 的 E21–E51 全是占位集；加更/花絮特辑/先导片/特别加更走 variety-extras（Season 0）。",
    verifiedAt: "2026-12-20",
  },
};

/** Season layout for a numeric TMDB id + season number, or undefined when none is registered. */
export function seasonLayoutOverride(
  tmdbId: number | undefined | null,
  seasonNumber: number | undefined | null,
): SeasonLayoutOverride | undefined {
  if (!tmdbId || !seasonNumber || tmdbId <= 0 || seasonNumber <= 0) return undefined;
  return SEASON_LAYOUT_OVERRIDES[`${Math.trunc(tmdbId)}_s${Math.trunc(seasonNumber)}`];
}

/** Parse `tmdb_tv_231620` → 231620 (undefined for anything else). */
export function tmdbIdFromMediaTitleId(mediaTitleId: string | undefined | null): number | undefined {
  if (!mediaTitleId) return undefined;
  const match = /^tmdb_(?:tv|anime)_(\d+)$/.exec(mediaTitleId.trim());
  if (!match?.[1]) return undefined;
  const id = Number(match[1]);
  return Number.isFinite(id) && id > 0 ? id : undefined;
}

/** Every registered override key — for diagnostics/tests. */
export function seasonLayoutOverrideKeys(): string[] {
  return Object.keys(SEASON_LAYOUT_OVERRIDES).sort();
}

export interface SeasonLayoutClamp {
  totalEpisodes: number;
  latestAiredEpisode: number;
  /** True when the override actually changed something. */
  clamped: boolean;
  override: SeasonLayoutOverride;
}

/**
 * Clamp a season's episode totals onto its layout override.
 *
 * - `totalEpisodes` → at most `officialEpisodeCount` (never grows past it, so TMDB's
 *   placeholder padding cannot re-inflate a mapped season).
 * - `latestAiredEpisode` → at most the clamped total (an aired cursor inside the
 *   placeholder tail is meaningless).
 *
 * The clamp is idempotent and safe to call on every sync/init.
 */
export function clampSeasonToLayout(input: {
  mediaTitleId?: string | null;
  tmdbId?: number | null;
  seasonNumber: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
}): { totalEpisodes: number; latestAiredEpisode: number; clamped: boolean; hasOverride: boolean } {
  const tmdbId = input.tmdbId ?? tmdbIdFromMediaTitleId(input.mediaTitleId);
  const override = seasonLayoutOverride(tmdbId, input.seasonNumber);
  if (!override) {
    return {
      totalEpisodes: input.totalEpisodes,
      latestAiredEpisode: input.latestAiredEpisode,
      clamped: false,
      hasOverride: false,
    };
  }
  const official = override.officialEpisodeCount;
  const totalEpisodes = Math.min(Math.max(0, input.totalEpisodes), official);
  const latestAiredEpisode = Math.min(Math.max(0, input.latestAiredEpisode), totalEpisodes);
  return {
    totalEpisodes,
    latestAiredEpisode,
    clamped: totalEpisodes !== input.totalEpisodes || latestAiredEpisode !== input.latestAiredEpisode,
    hasOverride: true,
  };
}

/** Episode numbers that a season's stored episode list carries beyond the official count.
 *  Used by the data repair to drop placeholder rows; empty for un-mapped seasons. */
export function inertEpisodeNumbers(input: {
  mediaTitleId?: string | null;
  tmdbId?: number | null;
  seasonNumber: number;
  totalEpisodes: number;
}): number[] {
  const tmdbId = input.tmdbId ?? tmdbIdFromMediaTitleId(input.mediaTitleId);
  const override = seasonLayoutOverride(tmdbId, input.seasonNumber);
  if (!override) return [];
  const out: number[] = [];
  for (let n = override.officialEpisodeCount + 1; n <= input.totalEpisodes; n += 1) out.push(n);
  return out;
}
