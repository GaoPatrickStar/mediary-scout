import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  embyUserIdForAccount,
  EMBY_LIBRARY_IDS,
  ensureVirtualEmbyToken,
  handleVirtualEmbyRequest,
  InMemoryWorkflowRepository,
  setVirtualEmbyEnabled,
  type VirtualEmbyRequest,
} from "../src/index.js";

function makeReq(
  method: string,
  path: string,
  opts: { token?: string; query?: Record<string, string> } = {},
): VirtualEmbyRequest {
  const headers = new Headers();
  if (opts.token) headers.set("X-Emby-Token", opts.token);
  const query = new URLSearchParams(opts.query ?? {});
  return {
    method,
    pathSegments: path.split("/").filter(Boolean),
    query,
    headers,
    origin: "https://scout.test",
  };
}

describe("Virtual Emby derived sub-category Tags", () => {
  it("attaches sub-category Tags/TagItems, exposes them in Filters/Filters2 & /Tags, and filters by Tags (including aliases)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.createAccount({
      id: DEFAULT_ACCOUNT_ID,
      username: "owner",
      passwordHash: "hash",
      groupId: null,
      isOwner: true,
      createdAt: "2024-01-01T00:00:00.000Z",
    });
    await setVirtualEmbyEnabled(repo, true);
    const token = await ensureVirtualEmbyToken(repo, DEFAULT_ACCOUNT_ID);
    const userId = embyUserIdForAccount(DEFAULT_ACCOUNT_ID);

    const driveId = "cs_115";
    await repo.upsertConnectedStorage({
      id: driveId,
      accountId: DEFAULT_ACCOUNT_ID,
      provider: "pan115",
      providerUid: "u115",
      label: "115",
      payload: { cookie: "UID=1" },
      createdAt: "2024-01-01T00:00:00Z",
    });

    const seed = async (input: {
      id: string;
      tmdbId: number;
      type: "movie" | "tv" | "anime";
      title: string;
      originCountries: string[];
      seasonId: string;
      genres?: string[];
    }) => {
      await repo.saveWorkflowRunSnapshot({
        accountId: DEFAULT_ACCOUNT_ID,
        connectedStorageId: driveId,
        title: {
          id: input.id,
          tmdbId: input.tmdbId,
          type: input.type,
          title: input.title,
          originalTitle: input.title,
          year: 2024,
          aliases: [],
          originCountries: input.originCountries,
        },
        season: {
          id: input.seasonId,
          mediaTitleId: input.id,
          seasonNumber: 1,
          status: "completed",
          qualityPreference: "4K",
          storageDirectoryId: `dir_${input.tmdbId}`,
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "metadata",
        },
        episodes: [
          {
            trackedSeasonId: input.seasonId,
            episodeCode: "S01E01",
            airDate: "2024-01-01",
            title: "EP1",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: [`file_${input.tmdbId}`],
          },
        ],
        workflowRun: {
          id: `run_${input.tmdbId}`,
          kind: input.type === "movie" ? "movie_init" : "type1_package_init",
          status: "succeeded",
          trackedSeasonId: input.seasonId,
          startedAt: "2024-01-01T00:00:00Z",
          finishedAt: "2024-01-01T00:05:00Z",
          auditEvents: [],
        },
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
      await repo.upsertEpisodeCopies([
        {
          trackedSeasonId: input.seasonId,
          episodeCode: "S01E01",
          storageId: driveId,
          fileIds: [`file_${input.tmdbId}`],
          sizeBytes: 1_000_000_000,
          quality: "4K",
          runId: `run_${input.tmdbId}`,
          recordedAt: "2024-01-01T00:05:00Z",
          fileStatus: "present",
          verifiedAt: "2024-01-01T00:05:00Z",
        },
      ]);
      if (input.genres) {
        await repo.upsertTmdbEnrichment({
          tmdbKind: input.type === "movie" ? "movie" : "tv",
          tmdbId: input.tmdbId,
          seasonNumber: 0,
          titleData: { genres: input.genres, studios: [], people: [] },
          fetchedAt: "2024-01-01T00:00:00Z",
        });
      }
    };

    await seed({
      id: "tmdb_movie_1",
      tmdbId: 1,
      type: "movie",
      title: "流浪地球",
      originCountries: ["CN"],
      seasonId: "tmdb_movie_1_movie",
    });
    await seed({
      id: "tmdb_movie_2",
      tmdbId: 2,
      type: "movie",
      title: "盗梦空间",
      originCountries: ["US"],
      seasonId: "tmdb_movie_2_movie",
    });
    await seed({
      id: "tmdb_tv_3",
      tmdbId: 3,
      type: "tv",
      title: "庆余年",
      originCountries: ["CN"],
      seasonId: "tmdb_tv_3_s1",
    });
    await seed({
      id: "tmdb_tv_4",
      tmdbId: 4,
      type: "tv",
      title: "熊家餐馆",
      originCountries: ["US"],
      seasonId: "tmdb_tv_4_s1",
    });
    await seed({
      id: "tmdb_tv_5",
      tmdbId: 5,
      type: "anime",
      title: "孤独摇滚",
      originCountries: ["JP"],
      seasonId: "tmdb_tv_5_s1",
      genres: ["动画"],
    });
    await seed({
      id: "tmdb_tv_6",
      tmdbId: 6,
      type: "anime",
      title: "凡人修仙传",
      originCountries: ["CN"],
      seasonId: "tmdb_tv_6_s1",
      genres: ["动画"],
    });

    const ctx = { repository: repo, resolveDownloadLink: vi.fn() };

    // 1. Filters & Filters2 return derived Tags scoped by library
    const tvFilters = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Filters", { token, query: { ParentId: EMBY_LIBRARY_IDS.tv } }),
      ctx,
    );
    expect(tvFilters.kind).toBe("json");
    if (tvFilters.kind === "json") {
      expect((tvFilters.body as { Tags: string[] }).Tags).toEqual(["国产剧", "欧美剧"]);
    }

    const animeFilters2 = await handleVirtualEmbyRequest(
      makeReq("GET", "/Items/Filters2", { token, query: { ParentId: EMBY_LIBRARY_IDS.anime } }),
      ctx,
    );
    expect(animeFilters2.kind).toBe("json");
    if (animeFilters2.kind === "json") {
      const tags = (animeFilters2.body as { Tags: Array<{ Name: string; Id: string }> }).Tags;
      expect(tags.map((t) => t.Name)).toEqual(["国漫", "日番"]);
      expect(tags.every((t) => t.Id.startsWith("tag_"))).toBe(true);
    }

    // 2. GET /Tags returns tag items
    const tagsRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Tags", { token, query: { ParentId: EMBY_LIBRARY_IDS.movies } }),
      ctx,
    );
    expect(tagsRes.kind).toBe("json");
    if (tagsRes.kind === "json") {
      const items = (tagsRes.body as { Items: Array<{ Name: string; Type: string }> }).Items;
      expect(items.map((i) => i.Name)).toEqual(["华语电影", "外语电影"]);
      expect(items[0]?.Type).toBe("Tag");
    }

    // 3. Filtering Items by canonical tag AND alias ("美剧" -> "欧美剧")
    const usTv = await handleVirtualEmbyRequest(
      makeReq("GET", `/Users/${userId}/Items`, {
        token,
        query: { ParentId: EMBY_LIBRARY_IDS.tv, Tags: "美剧" },
      }),
      ctx,
    );
    expect(usTv.kind).toBe("json");
    if (usTv.kind === "json") {
      const items = (usTv.body as { Items: Array<{ Name: string; Tags: string[] }> }).Items;
      expect(items.map((i) => i.Name)).toEqual(["熊家餐馆"]);
      expect(items[0]?.Tags).toEqual(["欧美剧"]);
    }

    // 4. Filtering by TagIds
    if (animeFilters2.kind === "json") {
      const jpAnimeTag = (animeFilters2.body as { Tags: Array<{ Name: string; Id: string }> }).Tags.find(
        (t) => t.Name === "日番",
      )!;
      const jpAnime = await handleVirtualEmbyRequest(
        makeReq("GET", "/Items", {
          token,
          query: { ParentId: EMBY_LIBRARY_IDS.anime, TagIds: jpAnimeTag.Id },
        }),
        ctx,
      );
      expect(jpAnime.kind).toBe("json");
      if (jpAnime.kind === "json") {
        const items = (jpAnime.body as { Items: Array<{ Name: string }> }).Items;
        expect(items.map((i) => i.Name)).toEqual(["孤独摇滚"]);
      }
    }

    // 5. Hills-style facet discovery via /Users/{uid}/Items?IncludeItemTypes=Tag
    const hillsTags = await handleVirtualEmbyRequest(
      makeReq("GET", `/Users/${userId}/Items`, {
        token,
        query: {
          Recursive: "true",
          ParentId: EMBY_LIBRARY_IDS.tv,
          IncludeItemTypes: "Tag",
          SortBy: "SortName",
          SortOrder: "Ascending",
          Limit: "60",
          StartIndex: "0",
        },
      }),
      ctx,
    );
    expect(hillsTags.kind).toBe("json");
    if (hillsTags.kind === "json") {
      const items = (hillsTags.body as { Items: Array<{ Name: string; Type: string }> }).Items;
      expect(items.map((i) => i.Name)).toEqual(["国产剧", "欧美剧"]);
      expect(items.every((i) => i.Type === "Tag")).toBe(true);
    }

    // 6. Hills-style facet endpoints: /Genres, /Years, /Studios, /OfficialRatings
    const genresRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Genres", {
        token,
        query: {
          ParentId: EMBY_LIBRARY_IDS.anime,
          IncludeItemTypes: "Series",
          SortBy: "SortName",
          SortOrder: "Ascending",
        },
      }),
      ctx,
    );
    expect(genresRes.kind).toBe("json");
    if (genresRes.kind === "json") {
      const items = (genresRes.body as { Items: Array<{ Name: string; Type: string }> }).Items;
      expect(items.map((i) => i.Name)).toEqual(["动画"]);
      expect(items[0]?.Type).toBe("Genre");
    }

    const yearsRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/Years", {
        token,
        query: { ParentId: EMBY_LIBRARY_IDS.tv, IncludeItemTypes: "Series" },
      }),
      ctx,
    );
    expect(yearsRes.kind).toBe("json");
    if (yearsRes.kind === "json") {
      const items = (yearsRes.body as { Items: Array<{ Name: string; Type: string }> }).Items;
      expect(items.map((i) => i.Name)).toEqual(["2024"]);
      expect(items[0]?.Type).toBe("Year");
    }

    const ratingsRes = await handleVirtualEmbyRequest(
      makeReq("GET", "/OfficialRatings", { token, query: { ParentId: EMBY_LIBRARY_IDS.tv } }),
      ctx,
    );
    expect(ratingsRes.kind).toBe("json");
    if (ratingsRes.kind === "json") {
      expect((ratingsRes.body as { TotalRecordCount: number }).TotalRecordCount).toBe(0);
    }

    // 7. Filtering by facet IDs/years returned from the facet endpoints
    if (genresRes.kind === "json") {
      const animeGenreId = (genresRes.body as { Items: Array<{ Id: string }> }).Items[0]!.Id;
      const byGenreId = await handleVirtualEmbyRequest(
        makeReq("GET", `/Users/${userId}/Items`, {
          token,
          query: {
            ParentId: EMBY_LIBRARY_IDS.anime,
            IncludeItemTypes: "Series",
            GenreIds: animeGenreId,
          },
        }),
        ctx,
      );
      expect(byGenreId.kind).toBe("json");
      if (byGenreId.kind === "json") {
        const names = (byGenreId.body as { Items: Array<{ Name: string }> }).Items.map((i) => i.Name);
        expect(names).toEqual(["凡人修仙传", "孤独摇滚"]);
      }
    }

    const byYearIds = await handleVirtualEmbyRequest(
      makeReq("GET", `/Users/${userId}/Items`, {
        token,
        query: {
          ParentId: EMBY_LIBRARY_IDS.tv,
          IncludeItemTypes: "Series",
          YearIds: "2024",
        },
      }),
      ctx,
    );
    expect(byYearIds.kind).toBe("json");
    if (byYearIds.kind === "json") {
      const names = (byYearIds.body as { Items: Array<{ Name: string }> }).Items.map((i) => i.Name);
      expect(names.sort()).toEqual(["庆余年", "熊家餐馆"]);
    }
  });
});
