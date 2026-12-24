import { describe, expect, it, vi } from "vitest";
import {
  extractExternalIdsFromPath,
  getSearchPageView,
  InMemoryMediaSearchCache,
  InMemoryWorkflowRepository,
  parseExternalIdQuery,
  TmdbNotFoundError,
  TmdbSearchProvider,
} from "../src/index.js";

describe("parseExternalIdQuery", () => {
  it("parses explicit TMDB, IMDb, TheTVDB, Douban, and Bangumi IDs and URLs", () => {
    expect(parseExternalIdQuery("tmdb:1399")).toEqual({ source: "tmdb", id: "1399" });
    expect(parseExternalIdQuery("tmdbid=27205")).toEqual({ source: "tmdb", id: "27205" });
    expect(parseExternalIdQuery("{tmdb-1399}")).toEqual({ source: "tmdb", id: "1399" });
    expect(parseExternalIdQuery("[tmdbid=27205]")).toEqual({ source: "tmdb", id: "27205" });
    expect(parseExternalIdQuery("tmdb/tv/1399")).toEqual({ source: "tmdb", id: "1399", mediaHint: "tv" });
    expect(parseExternalIdQuery("https://www.themoviedb.org/movie/27205-inception")).toEqual({
      source: "tmdb",
      id: "27205",
      mediaHint: "movie",
    });

    expect(parseExternalIdQuery("tt0944947")).toEqual({ source: "imdb", id: "tt0944947" });
    expect(parseExternalIdQuery("imdb:tt1375666")).toEqual({ source: "imdb", id: "tt1375666" });
    expect(parseExternalIdQuery("https://www.imdb.com/title/tt1375666/")).toEqual({
      source: "imdb",
      id: "tt1375666",
    });

    expect(parseExternalIdQuery("tvdb:121361")).toEqual({ source: "tvdb", id: "121361" });
    expect(parseExternalIdQuery("thetvdb=121361")).toEqual({ source: "tvdb", id: "121361" });
    expect(parseExternalIdQuery("https://thetvdb.com/dereferrer/series/121361")).toEqual({
      source: "tvdb",
      id: "121361",
      mediaHint: "tv",
    });

    expect(parseExternalIdQuery("douban:1292052")).toEqual({ source: "douban", id: "1292052" });
    expect(parseExternalIdQuery("db=1292052")).toEqual({ source: "douban", id: "1292052" });
    expect(parseExternalIdQuery("https://movie.douban.com/subject/1292052/")).toEqual({
      source: "douban",
      id: "1292052",
    });

    expect(parseExternalIdQuery("bangumi:328609")).toEqual({ source: "bangumi", id: "328609" });
    expect(parseExternalIdQuery("bgm-328609")).toEqual({ source: "bangumi", id: "328609" });
    expect(parseExternalIdQuery("https://bgm.tv/subject/328609")).toEqual({
      source: "bangumi",
      id: "328609",
    });
  });

  it("does NOT treat bare numbers (like movie titles 2012 or 1917) or plain text as external IDs", () => {
    expect(parseExternalIdQuery("2012")).toBeNull();
    expect(parseExternalIdQuery("1917")).toBeNull();
    expect(parseExternalIdQuery("300")).toBeNull();
    expect(parseExternalIdQuery("咒术回战")).toBeNull();
    expect(parseExternalIdQuery("男主带着小绿瓶修仙")).toBeNull();
  });

  it("extracts external IDs embedded in library folder/file paths", () => {
    expect(extractExternalIdsFromPath("盗梦空间 (2010) {tmdb-27205}")).toEqual({ tmdbId: 27205 });
    expect(extractExternalIdsFromPath("权力的游戏 (2011) [tmdbid=1399] [tvdb=121361] [tt0944947]")).toEqual({
      tmdbId: 1399,
      tvdbId: "121361",
      imdbId: "tt0944947",
    });
    expect(extractExternalIdsFromPath("孤独摇滚 [bgm-328609] [douban=35372742]")).toEqual({
      bangumiId: "328609",
      doubanId: "35372742",
    });
  });
});

describe("TmdbSearchProvider external ID direct lookups", () => {
  it("routes tmdbid queries directly to /tv/{id} and /movie/{id} without calling search/multi", async () => {
    const calls: string[] = [];
    const provider = new TmdbSearchProvider({
      readToken: "token",
      fetchJson: async (url) => {
        calls.push(url);
        if (url.includes("/tv/1399?")) {
          return {
            id: 1399,
            name: "权力的游戏",
            original_name: "Game of Thrones",
            first_air_date: "2011-04-17",
            overview: "冰与火之歌",
            seasons: [{ season_number: 1, episode_count: 10 }],
          };
        }
        if (url.includes("/movie/1399?")) {
          throw new TmdbNotFoundError("404");
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const results = await provider.searchMedia({ query: "tmdbid=1399" });
    expect(calls.every((u) => !u.includes("/search/multi"))).toBe(true);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ tmdbId: 1399, mediaType: "tv", title: "权力的游戏" });
  });

  it("routes IMDb and TheTVDB queries directly to TMDB /find", async () => {
    const calls: string[] = [];
    const provider = new TmdbSearchProvider({
      readToken: "token",
      fetchJson: async (url) => {
        calls.push(url);
        if (url.includes("/find/tt1375666?")) {
          return {
            movie_results: [
              {
                id: 27205,
                title: "盗梦空间",
                original_title: "Inception",
                release_date: "2010-07-15",
                overview: "梦境",
                poster_path: null,
                backdrop_path: null,
              },
            ],
            tv_results: [],
          };
        }
        if (url.includes("/find/121361?")) {
          return {
            movie_results: [],
            tv_results: [
              {
                id: 1399,
                name: "权力的游戏",
                original_name: "Game of Thrones",
                first_air_date: "2011-04-17",
                overview: "",
                poster_path: null,
                backdrop_path: null,
              },
            ],
          };
        }
        if (url.includes("/tv/1399?")) {
          return {
            id: 1399,
            name: "权力的游戏",
            original_name: "Game of Thrones",
            first_air_date: "2011-04-17",
            seasons: [{ season_number: 1, episode_count: 10 }],
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    const imdbRes = await provider.searchMedia({ query: "tt1375666" });
    expect(imdbRes).toHaveLength(1);
    expect(imdbRes[0]).toMatchObject({ tmdbId: 27205, mediaType: "movie", title: "盗梦空间" });

    const tvdbRes = await provider.searchMedia({ query: "tvdb:121361" });
    expect(tvdbRes).toHaveLength(1);
    expect(tvdbRes[0]).toMatchObject({ tmdbId: 1399, mediaType: "tv", title: "权力的游戏" });
    expect(calls.every((u) => !u.includes("/search/multi"))).toBe(true);
  });

  it("resolves Douban URL via IMDb HTML fallback -> TMDB /find", async () => {
    const provider = new TmdbSearchProvider({
      readToken: "token",
      externalFetchText: async (url) => {
        if (url.includes("m.douban.com/rexxar")) {
          return { ok: false, status: 403, text: "" };
        }
        if (url.includes("movie.douban.com/subject/1292052/")) {
          return {
            ok: true,
            status: 200,
            text: `<title>肖申克的救赎 (豆瓣)</title><span class="year">(1994)</span>IMDb: tt0111161`,
          };
        }
        throw new Error(`Unexpected external URL ${url}`);
      },
      fetchJson: async (url) => {
        if (url.includes("/find/tt0111161?")) {
          return {
            movie_results: [
              {
                id: 278,
                title: "肖申克的救赎",
                original_title: "The Shawshank Redemption",
                release_date: "1994-09-23",
                overview: "",
                poster_path: null,
                backdrop_path: null,
              },
            ],
            tv_results: [],
          };
        }
        throw new Error(`Unexpected TMDB URL ${url}`);
      },
    });

    const results = await provider.searchMedia({
      query: "https://movie.douban.com/subject/1292052/",
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ tmdbId: 278, mediaType: "movie", title: "肖申克的救赎" });
  });

  it("resolves Bangumi ID via Bangumi v0 subject API -> ranked TMDB TV match", async () => {
    const provider = new TmdbSearchProvider({
      readToken: "token",
      externalFetchText: async (url) => {
        if (url === "https://api.bgm.tv/v0/subjects/328609") {
          return {
            ok: true,
            status: 200,
            text: JSON.stringify({
              id: 328609,
              type: 2,
              platform: "TV",
              name: "ぼっち・ざ・ろっく！",
              name_cn: "孤独摇滚！",
              date: "2022-10-08",
              infobox: [],
            }),
          };
        }
        throw new Error(`Unexpected external URL ${url}`);
      },
      fetchJson: async (url) => {
        if (url.includes("/search/tv?")) {
          return {
            results: [
              {
                id: 999999,
                name: "孤独摇滚 2010",
                original_name: "Other",
                first_air_date: "2010-01-01",
                overview: "",
              },
              {
                id: 119100,
                name: "孤独摇滚！",
                original_name: "ぼっち・ざ・ろっく！",
                first_air_date: "2022-10-08",
                overview: "",
              },
            ],
          };
        }
        if (url.includes("/tv/119100?")) {
          return {
            id: 119100,
            name: "孤独摇滚！",
            original_name: "ぼっち・ざ・ろっく！",
            first_air_date: "2022-10-08",
            seasons: [{ season_number: 1, episode_count: 12 }],
          };
        }
        if (url.includes("/tv/999999?")) {
          return {
            id: 999999,
            name: "孤独摇滚 2010",
            original_name: "Other",
            first_air_date: "2010-01-01",
            seasons: [{ season_number: 1, episode_count: 10 }],
          };
        }
        throw new Error(`Unexpected TMDB URL ${url}`);
      },
    });

    const results = await provider.searchMedia({ query: "bgm:328609" });
    expect(results[0]).toMatchObject({ tmdbId: 119100, mediaType: "tv", title: "孤独摇滚！" });
  });

  it("never falls back to LLM natural-language guessing and does not cache empty results for explicit external IDs", async () => {
    const resolveTitles = vi.fn(async () => ["错误猜测"]);
    const cache = new InMemoryMediaSearchCache();
    const view = await getSearchPageView({
      query: "tmdb:99999999",
      provider: { searchMedia: async () => [] },
      cache,
      repository: new InMemoryWorkflowRepository(),
      resolveTitles,
    });
    expect(view.state).toBe("ready");
    expect(view.candidates).toEqual([]);
    expect(view.interpretedQuery).toBeUndefined();
    expect(resolveTitles).not.toHaveBeenCalled();
    expect(await cache.get("tmdb:99999999")).toBeNull();
  });
});
