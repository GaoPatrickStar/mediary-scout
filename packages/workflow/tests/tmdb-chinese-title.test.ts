import { describe, expect, it } from "vitest";
import {
  isChineseTitleCandidate,
  preferredTmdbChineseTitle,
  prepareMovieTarget,
  prepareTrackingTarget,
  resolveLocalizedTmdbTitle,
  titleNeedsChineseLocalization,
  TmdbMetadataProvider,
  TmdbSearchProvider,
} from "../src/index.js";

describe("tmdb-chinese-title", () => {
  it("detects when a title needs Chinese localization (English, Japanese Kana, Korean Hangul, empty)", () => {
    expect(titleNeedsChineseLocalization("")).toBe(true);
    expect(titleNeedsChineseLocalization("The Bear")).toBe(true);
    expect(titleNeedsChineseLocalization("呪術廻戦")).toBe(false); // pure Kanji (Han)
    expect(titleNeedsChineseLocalization("ぼっち・ざ・ろっく！")).toBe(true);
    expect(titleNeedsChineseLocalization("鬼滅の刃")).toBe(true);
    expect(titleNeedsChineseLocalization("오징어 게임")).toBe(true);
    expect(titleNeedsChineseLocalization("熊家餐馆")).toBe(false);
  });

  it("rejects Japanese Kana / Korean Hangul candidates even when mixed with Kanji", () => {
    expect(isChineseTitleCandidate("鬼滅の刃")).toBe(false);
    expect(isChineseTitleCandidate("鬼灭之刃")).toBe(true);
    expect(isChineseTitleCandidate("The Bear")).toBe(false);
  });

  it("prioritizes CN -> SG -> HK -> TW across alternatives and zh translations", () => {
    expect(
      preferredTmdbChineseTitle(
        [
          { country: "TW", title: "大熊餐廳" },
          { country: "HK", title: "大熊餐廳港译" },
          { country: "CN", title: "熊家餐馆" },
        ],
        [{ country: "TW", language: "zh", title: "大熊餐廳" }],
      ),
    ).toBe("熊家餐馆");

    expect(
      preferredTmdbChineseTitle(
        [{ country: "TW", title: "大熊餐廳" }],
        [{ country: "SG", language: "zh", title: "熊家厨房" }],
      ),
    ).toBe("熊家厨房");

    expect(
      preferredTmdbChineseTitle(
        [{ country: "US", title: "The Bear" }],
        [{ country: "HK", language: "zh", title: "大熊餐廳" }],
      ),
    ).toBe("大熊餐廳");
  });

  it("localizes English/Japanese titles to Chinese and merges multi-region Chinese aliases", () => {
    const res = resolveLocalizedTmdbTitle({
      title: "The Bear",
      originalTitle: "The Bear",
      alternatives: [
        { country: "CN", title: "熊家餐馆" },
        { country: "TW", title: "大熊餐廳" },
        { country: "US", title: "The Bear" },
      ],
      translations: [
        { country: "HK", language: "zh", title: "大熊餐廳" },
        { country: "SG", language: "zh", title: "熊家餐馆" },
      ],
    });

    expect(res.title).toBe("熊家餐馆");
    expect(res.originalTitle).toBe("The Bear");
    expect(res.aliases).toEqual(["The Bear", "大熊餐廳"]);
  });

  it("applies Chinese title fallback and regional aliases in prepareMovieTarget & prepareTrackingTarget", async () => {
    const metadataProvider = new TmdbMetadataProvider({
      readToken: "token",
      fetchJson: async (url) => {
        if (url.includes("/movie/999?")) {
          return {
            id: 999,
            title: "Past Lives",
            original_title: "Past Lives",
            release_date: "2023-06-02",
            overview: "",
            poster_path: null,
            backdrop_path: null,
            genres: [{ id: 18 }],
            production_countries: [{ iso_3166_1: "US" }],
            alternative_titles: {
              titles: [
                { iso_3166_1: "TW", title: "之前的我們" },
                { iso_3166_1: "HK", title: "從前的我們" },
                { iso_3166_1: "CN", title: "过往人生" },
              ],
            },
            translations: { translations: [] },
          };
        }
        if (url.includes("/tv/888?")) {
          return {
            id: 888,
            name: "鬼滅の刃",
            original_name: "鬼滅の刃",
            first_air_date: "2019-04-06",
            number_of_episodes: 26,
            overview: "",
            poster_path: null,
            backdrop_path: null,
            genres: [{ id: 16 }],
            origin_country: ["JP"],
            seasons: [{ season_number: 1, episode_count: 26 }],
            alternative_titles: {
              results: [{ iso_3166_1: "TW", title: "鬼滅之刃" }],
            },
            translations: {
              translations: [
                { iso_3166_1: "CN", iso_639_1: "zh", data: { name: "鬼灭之刃" } },
              ],
            },
          };
        }
        if (url.includes("/tv/888/season/1?")) {
          return {
            season_number: 1,
            episodes: [{ episode_number: 1, air_date: "2019-04-06", name: "残酷" }],
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const movie = await prepareMovieTarget({
      tmdbId: 999,
      qualityPreference: "4K",
      metadataProvider,
    });
    expect(movie.title.title).toBe("过往人生");
    expect(movie.title.originalTitle).toBe("Past Lives");
    expect(movie.title.aliases).toEqual(["Past Lives", "從前的我們", "之前的我們"]);

    const tv = await prepareTrackingTarget({
      tmdbId: 888,
      mediaType: "tv",
      seasonNumber: 1,
      qualityPreference: "1080p",
      metadataProvider,
      now: new Date("2026-01-01T00:00:00Z"),
    });
    expect(tv.title.title).toBe("鬼灭之刃");
    expect(tv.title.originalTitle).toBe("鬼滅の刃");
    expect(tv.title.aliases).toEqual(["鬼滅の刃", "鬼滅之刃"]);
  });

  it("localizes non-Chinese search candidates (both movie and TV) via details fallback", async () => {
    const provider = new TmdbSearchProvider({
      readToken: "token",
      fetchJson: async (url) => {
        if (url.includes("/search/multi?")) {
          return {
            results: [
              {
                id: 136315,
                media_type: "tv",
                name: "The Bear",
                original_name: "The Bear",
                first_air_date: "2022-06-23",
                overview: "",
                poster_path: null,
                backdrop_path: null,
              },
              {
                id: 666277,
                media_type: "movie",
                title: "Past Lives",
                original_title: "Past Lives",
                release_date: "2023-06-02",
                overview: "",
                poster_path: null,
                backdrop_path: null,
              },
            ],
          };
        }
        if (url.includes("/tv/136315?")) {
          return {
            id: 136315,
            name: "The Bear",
            original_name: "The Bear",
            first_air_date: "2022-06-23",
            seasons: [{ season_number: 1, episode_count: 8 }],
            alternative_titles: { results: [{ iso_3166_1: "CN", title: "熊家餐馆" }] },
          };
        }
        if (url.includes("/movie/666277?")) {
          return {
            id: 666277,
            title: "Past Lives",
            original_title: "Past Lives",
            release_date: "2023-06-02",
            translations: {
              translations: [{ iso_3166_1: "CN", iso_639_1: "zh", data: { title: "过往人生" } }],
            },
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const results = await provider.searchMedia({ query: "The Bear" });
    expect(results.map((c) => c.title)).toEqual(["熊家餐馆", "过往人生"]);
  });
});
