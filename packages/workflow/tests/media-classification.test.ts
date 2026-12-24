import { describe, expect, it } from "vitest";
import {
  classifyMediaSubCategory,
  classifyMediaType,
  normalizeCategoryAlias,
} from "../src/index.js";

describe("classifyMediaType", () => {
  it("classifies a Japanese animation series as anime", () => {
    expect(
      classifyMediaType({ baseType: "tv", genreIds: [16, 10765], originCountries: ["JP"] }),
    ).toBe("anime");
  });

  it("classifies a Chinese animation series (国漫) as anime", () => {
    // 国漫 (e.g. 一人之下): Animation genre + CN origin → 动漫 shelf, like 日漫.
    expect(classifyMediaType({ baseType: "tv", genreIds: [16], originCountries: ["CN"] })).toBe(
      "anime",
    );
  });

  it("keeps a Japanese animated MOVIE as a movie (a film is a film)", () => {
    // 你的名字 / 千与千寻: animation genre + JP, but a movie stays a movie — it
    // belongs on the 电影 shelf and routes to the movie agent, not 动漫.
    expect(classifyMediaType({ baseType: "movie", genreIds: [16], originCountries: ["JP"] })).toBe(
      "movie",
    );
  });

  it("keeps a Chinese animated MOVIE as a movie too", () => {
    expect(classifyMediaType({ baseType: "movie", genreIds: [16], originCountries: ["CN"] })).toBe(
      "movie",
    );
  });

  it("classifies a Western animation series (美漫, e.g. 无敌少侠) as anime — any animation counts", () => {
    expect(classifyMediaType({ baseType: "tv", genreIds: [16], originCountries: ["US"] })).toBe(
      "anime",
    );
  });

  it("classifies a Korean animation series as anime too (origin no longer matters)", () => {
    expect(classifyMediaType({ baseType: "tv", genreIds: [16], originCountries: ["KR"] })).toBe(
      "anime",
    );
  });

  it("classifies an animation series with no origin info as anime (genre is the only signal)", () => {
    expect(classifyMediaType({ baseType: "tv", genreIds: [16], originCountries: [] })).toBe("anime");
  });

  it("keeps a live-action Japanese series as tv (animation genre required)", () => {
    expect(classifyMediaType({ baseType: "tv", genreIds: [18], originCountries: ["JP"] })).toBe("tv");
  });

  it("falls back to the base type when genre/origin are unknown", () => {
    expect(classifyMediaType({ baseType: "movie", genreIds: [], originCountries: [] })).toBe("movie");
    expect(classifyMediaType({ baseType: "tv", genreIds: [], originCountries: [] })).toBe("tv");
  });
});

describe("classifyMediaSubCategory", () => {
  it("classifies movies into 华语电影 / 日韩电影 / 外语电影 / 动画电影 / 纪录片", () => {
    expect(classifyMediaSubCategory({ mediaType: "movie", originCountries: ["CN"] })).toBe("华语电影");
    expect(classifyMediaSubCategory({ mediaType: "movie", originCountries: ["HK"] })).toBe("华语电影");
    expect(classifyMediaSubCategory({ mediaType: "movie", originCountries: ["JP"] })).toBe("日韩电影");
    expect(classifyMediaSubCategory({ mediaType: "movie", originCountries: ["KR"] })).toBe("日韩电影");
    expect(classifyMediaSubCategory({ mediaType: "movie", originCountries: ["US"] })).toBe("外语电影");
    expect(
      classifyMediaSubCategory({ mediaType: "movie", originCountries: ["JP"], genres: ["动画"] }),
    ).toBe("动画电影");
    expect(
      classifyMediaSubCategory({ mediaType: "movie", originCountries: ["GB"], genres: ["纪录"] }),
    ).toBe("纪录片");
  });

  it("classifies TV series into 国产剧 / 日韩剧 / 欧美剧 / 综艺 / 纪录片 / 儿童 / 其他剧集", () => {
    expect(classifyMediaSubCategory({ mediaType: "tv", originCountries: ["CN"] })).toBe("国产剧");
    expect(classifyMediaSubCategory({ mediaType: "tv", originCountries: ["JP"] })).toBe("日韩剧");
    expect(classifyMediaSubCategory({ mediaType: "tv", originCountries: ["KR"] })).toBe("日韩剧");
    expect(classifyMediaSubCategory({ mediaType: "tv", originCountries: ["US"] })).toBe("欧美剧");
    expect(classifyMediaSubCategory({ mediaType: "tv", originCountries: ["GB"] })).toBe("欧美剧");
    expect(
      classifyMediaSubCategory({ mediaType: "tv", originCountries: ["CN"], genres: ["真人秀"] }),
    ).toBe("综艺");
    expect(
      classifyMediaSubCategory({ mediaType: "tv", originCountries: ["GB"], genreIds: [99] }),
    ).toBe("纪录片");
    expect(
      classifyMediaSubCategory({ mediaType: "tv", originCountries: ["US"], genreIds: [10762] }),
    ).toBe("儿童");
    expect(classifyMediaSubCategory({ mediaType: "tv", originCountries: [] })).toBe("其他剧集");
  });

  it("classifies anime into 国漫 / 日番 / 韩漫 / 欧美动漫 / 其他动漫", () => {
    expect(classifyMediaSubCategory({ mediaType: "anime", originCountries: ["CN"] })).toBe("国漫");
    expect(classifyMediaSubCategory({ mediaType: "anime", originCountries: ["JP"] })).toBe("日番");
    expect(classifyMediaSubCategory({ mediaType: "anime", originCountries: ["KR"] })).toBe("韩漫");
    expect(classifyMediaSubCategory({ mediaType: "anime", originCountries: ["US"] })).toBe("欧美动漫");
    expect(classifyMediaSubCategory({ mediaType: "anime", originCountries: [] })).toBe("其他动漫");
  });

  it("normalizes common Chinese & English category aliases", () => {
    expect(normalizeCategoryAlias("国产电视剧")).toBe("国产剧");
    expect(normalizeCategoryAlias("美剧")).toBe("欧美剧");
    expect(normalizeCategoryAlias("韩剧")).toBe("日韩剧");
    expect(normalizeCategoryAlias("国创")).toBe("国漫");
    expect(normalizeCategoryAlias("日漫")).toBe("日番");
    expect(normalizeCategoryAlias("美漫")).toBe("欧美动漫");
    expect(normalizeCategoryAlias("欧美电影")).toBe("外语电影");
    expect(normalizeCategoryAlias("国产电影")).toBe("华语电影");
    expect(normalizeCategoryAlias("unknown")).toBeNull();
  });
});
