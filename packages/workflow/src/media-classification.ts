import type { MediaType } from "./domain.js";
import { containsHan, containsKanaOrHangul } from "./tmdb-chinese-title.js";

/** TMDB genre id for "Animation" (shared by tv and movie). */
const ANIMATION_GENRE_ID = 16;
const DOCUMENTARY_GENRE_ID = 99;
const KIDS_GENRE_ID = 10762;
const REALITY_GENRE_ID = 10764;
const TALK_GENRE_ID = 10767;

/**
 * Refine a base TMDB type into the library's shelf type.
 *
 * - A **movie is always a movie** — an animated film (你的名字, 哪吒) belongs on the
 *   电影 shelf and routes to the movie agent. Animation genre never reshelves a film.
 * - A **series** becomes "anime" whenever it's the Animation genre, regardless of
 *   origin — 日漫 / 国漫 / 美漫 (无敌少侠) / anything animated. The 动漫 shelf means
 *   "all animated series", not a region. (`originCountries` is kept in the signature
 *   for callers but no longer affects the result.)
 */
export function classifyMediaType(input: {
  baseType: Extract<MediaType, "tv" | "movie">;
  genreIds: number[];
  originCountries: string[];
}): MediaType {
  if (input.baseType === "movie") {
    return "movie";
  }
  return input.genreIds.includes(ANIMATION_GENRE_ID) ? "anime" : "tv";
}

/**
 * Fine-grained display / facet sub-category derived purely from TMDB metadata
 * (never changes underlying cloud drive `Movies / TV / Anime` folders).
 */
export type MovieSubCategory = "华语电影" | "日韩电影" | "外语电影" | "动画电影" | "纪录片";
export type TvSubCategory = "国产剧" | "日韩剧" | "欧美剧" | "综艺" | "纪录片" | "儿童" | "其他剧集";
export type AnimeSubCategory = "国漫" | "日番" | "韩漫" | "欧美动漫" | "其他动漫";
export type MediaSubCategory = MovieSubCategory | TvSubCategory | AnimeSubCategory;

export const MEDIA_SUB_CATEGORIES_BY_TYPE: Readonly<Record<MediaType, readonly MediaSubCategory[]>> = {
  movie: ["华语电影", "日韩电影", "外语电影", "动画电影", "纪录片"],
  tv: ["国产剧", "日韩剧", "欧美剧", "综艺", "纪录片", "儿童", "其他剧集"],
  anime: ["国漫", "日番", "韩漫", "欧美动漫", "其他动漫"],
};

const CHINESE_COUNTRIES = new Set(["CN", "HK", "TW", "MO"]);
const CHINESE_LANGS = new Set(["ZH", "ZH-CN", "ZH-TW", "ZH-HK", "CN"]);
const JAPAN_COUNTRIES = new Set(["JP"]);
const KOREA_COUNTRIES = new Set(["KR", "KP"]);
const EAST_ASIAN_TV_COUNTRIES = new Set(["JP", "KR", "KP", "TH", "SG"]);
const WESTERN_COUNTRIES = new Set([
  "US", "GB", "UK", "FR", "DE", "CA", "AU", "NZ", "IE", "NL",
  "SE", "NO", "DK", "FI", "ES", "IT", "PT", "AT", "CH", "BE", "RU",
]);
const WESTERN_LANGS = new Set(["EN", "FR", "DE", "ES", "IT", "PT", "NL", "SV", "NO", "DA", "FI", "RU"]);

const ANIMATION_GENRE_NAMES = new Set(["动画", "动漫", "animation", "anime"]);
const DOCUMENTARY_GENRE_NAMES = new Set(["纪录", "纪录片", "documentary"]);
const VARIETY_GENRE_NAMES = new Set(["真人秀", "脱口秀", "综艺", "reality", "talk", "reality tv", "talk show"]);
const KIDS_GENRE_NAMES = new Set(["儿童", "kids", "children"]);

const CATEGORY_ALIAS_MAP: Readonly<Record<string, MediaSubCategory>> = {
  // Movies
  "华语电影": "华语电影",
  "国产电影": "华语电影",
  "华语片": "华语电影",
  "国产片": "华语电影",
  "港片": "华语电影",
  "台片": "华语电影",
  "日韩电影": "日韩电影",
  "日本电影": "日韩电影",
  "韩国电影": "日韩电影",
  "外语电影": "外语电影",
  "欧美电影": "外语电影",
  "外国电影": "外语电影",
  "西方电影": "外语电影",
  "foreign movie": "外语电影",
  "western movie": "外语电影",
  "动画电影": "动画电影",
  "动漫电影": "动画电影",
  "剧场版": "动画电影",
  // TV
  "国产剧": "国产剧",
  "国剧": "国产剧",
  "大陆剧": "国产剧",
  "华语剧": "国产剧",
  "国产电视剧": "国产剧",
  "大陆电视剧": "国产剧",
  "华语电视剧": "国产剧",
  "港剧": "国产剧",
  "台剧": "国产剧",
  "港台剧": "国产剧",
  "日韩剧": "日韩剧",
  "日韩电视剧": "日韩剧",
  "日剧": "日韩剧",
  "韩剧": "日韩剧",
  "泰剧": "日韩剧",
  "欧美剧": "欧美剧",
  "欧美电视剧": "欧美剧",
  "美剧": "欧美剧",
  "英剧": "欧美剧",
  "综艺": "综艺",
  "真人秀": "综艺",
  "脱口秀": "综艺",
  "variety": "综艺",
  "纪录片": "纪录片",
  "纪录": "纪录片",
  "documentary": "纪录片",
  "儿童": "儿童",
  "少儿": "儿童",
  "kids": "儿童",
  "其他剧集": "其他剧集",
  "未分类": "其他剧集",
  // Anime
  "国漫": "国漫",
  "国产动漫": "国漫",
  "国产动画": "国漫",
  "国创": "国漫",
  "日番": "日番",
  "日漫": "日番",
  "日本动漫": "日番",
  "日本动画": "日番",
  "番剧": "日番",
  "韩漫": "韩漫",
  "韩国动漫": "韩漫",
  "韩国动画": "韩漫",
  "欧美动漫": "欧美动漫",
  "美漫": "欧美动漫",
  "欧美动画": "欧美动漫",
  "西方动画": "欧美动漫",
  "其他动漫": "其他动漫",
  "其它动漫": "其他动漫",
};

/** Normalize a user/Emby category label or alias into its canonical `MediaSubCategory`. */
export function normalizeCategoryAlias(raw: string): MediaSubCategory | null {
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return CATEGORY_ALIAS_MAP[key] ?? null;
}

export interface MediaSubCategoryInput {
  mediaType: MediaType;
  genreIds?: readonly number[];
  genres?: readonly string[];
  originCountries?: readonly string[];
  originalLanguage?: string;
  title?: string;
  originalTitle?: string;
}

/**
 * Derive a display/filter sub-category (e.g. 国产剧 / 日韩剧 / 欧美剧 / 国漫 / 日番 /
 * 华语电影 / 外语电影 / 综艺 / 纪录片) from TMDB metadata.
 *
 * Strictly read-only presentation logic: never changes storage paths or `MediaType`.
 */
export function classifyMediaSubCategory(input: MediaSubCategoryInput): MediaSubCategory {
  const genreIdSet = new Set(input.genreIds ?? []);
  const genreNames = new Set(
    (input.genres ?? []).map((g) => g.trim().toLowerCase()).filter(Boolean),
  );
  const countries = new Set(
    (input.originCountries ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean),
  );
  const lang = (input.originalLanguage ?? "").trim().toUpperCase();

  const hasRegionMeta = countries.size > 0 || lang.length > 0;
  const orig = (input.originalTitle ?? "").trim();
  const titleText = `${input.title ?? ""} ${orig}`.trim();

  const hasGenre = (ids: readonly number[], names: ReadonlySet<string>): boolean => {
    for (const id of ids) {
      if (genreIdSet.has(id)) return true;
    }
    for (const name of genreNames) {
      if (names.has(name)) return true;
    }
    return false;
  };

  const isChinese =
    [...countries].some((c) => CHINESE_COUNTRIES.has(c)) ||
    CHINESE_LANGS.has(lang) ||
    (!hasRegionMeta && orig.length > 0 && containsHan(orig) && !containsKanaOrHangul(orig));

  const isJapanese =
    [...countries].some((c) => JAPAN_COUNTRIES.has(c)) ||
    lang === "JA" ||
    lang === "JP" ||
    (!hasRegionMeta && /[\u3040-\u30ff]/.test(orig || titleText));

  const isKorean =
    [...countries].some((c) => KOREA_COUNTRIES.has(c)) ||
    lang === "KO" ||
    lang === "KR" ||
    (!hasRegionMeta && /[\uac00-\ud7af]/.test(orig || titleText));

  const isEastAsian =
    isJapanese ||
    isKorean ||
    [...countries].some((c) => EAST_ASIAN_TV_COUNTRIES.has(c));

  const isWestern =
    [...countries].some((c) => WESTERN_COUNTRIES.has(c)) ||
    WESTERN_LANGS.has(lang);

  if (input.mediaType === "movie") {
    if (hasGenre([DOCUMENTARY_GENRE_ID], DOCUMENTARY_GENRE_NAMES)) return "纪录片";
    if (hasGenre([ANIMATION_GENRE_ID], ANIMATION_GENRE_NAMES)) return "动画电影";
    if (isChinese) return "华语电影";
    if (isJapanese || isKorean) return "日韩电影";
    return "外语电影";
  }

  if (input.mediaType === "anime") {
    if (isChinese) return "国漫";
    if (isJapanese) return "日番";
    if (isKorean) return "韩漫";
    if (isWestern) return "欧美动漫";
    return "其他动漫";
  }

  // TV series
  if (hasGenre([DOCUMENTARY_GENRE_ID], DOCUMENTARY_GENRE_NAMES)) return "纪录片";
  if (hasGenre([REALITY_GENRE_ID, TALK_GENRE_ID], VARIETY_GENRE_NAMES)) return "综艺";
  if (hasGenre([KIDS_GENRE_ID], KIDS_GENRE_NAMES)) return "儿童";
  if (isChinese) return "国产剧";
  if (isEastAsian) return "日韩剧";
  if (isWestern) return "欧美剧";
  return "其他剧集";
}
