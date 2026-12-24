import type {
  LatestAiredSource,
  MediaTitle,
  MediaType,
  TmdbEnrichedPerson,
  TmdbEpisodeEnrichment,
  TmdbSeasonEnrichment,
  TmdbTitleEnrichment,
  TrackedSeason,
} from "./domain.js";
import { classifyMediaType } from "./media-classification.js";
import { clampSeasonToLayout } from "./acquisition-v2/season-layout.js";
import type { MediaSearchCandidate, MediaSearchProvider } from "./search-view.js";
import {
  resolveLocalizedTmdbTitle,
  titleNeedsChineseLocalization,
  type TmdbAlternativeTitle,
  type TmdbTranslation,
} from "./tmdb-chinese-title.js";
import {
  parseExternalIdQuery,
  resolveBangumiSubjectHint,
  resolveDoubanSubjectHint,
  type ExternalIdQuery,
  type ExternalSubjectHint,
  type ExternalTextFetch,
} from "./external-id-lookup.js";

/** Refine a TV details record into tv/anime by genre + origin. */
function tvMediaType(details: TmdbTvDetails): MediaType {
  return classifyMediaType({
    baseType: "tv",
    genreIds: details.genres,
    originCountries: details.origin_country,
  });
}

export interface TmdbFetchInit {
  method: "GET";
  headers: Record<string, string>;
  /** Per-hop timeout the access chain picked for this access (direct = fail-fast,
   *  proxy = patient). defaultFetchJson honors it; injected fetchJson may ignore. */
  timeoutMs?: number;
}

export type TmdbFetchJson = (url: string, init: TmdbFetchInit) => Promise<unknown>;

export class TmdbHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "TmdbHttpError";
    this.status = status;
  }
}

export class TmdbNotFoundError extends TmdbHttpError {
  constructor(message: string) {
    super(message, 404);
    this.name = "TmdbNotFoundError";
  }
}

export const TMDB_DIRECT_BASE_URL = "https://api.themoviedb.org/3";

/** One way to reach TMDB: a base URL and an optional bearer token. The proxy
 *  access omits the token (the Worker injects the author's key server-side). */
export interface TmdbAccess {
  baseURL: string;
  readToken?: string;
}

function normalizeAccess(access: TmdbAccess): TmdbAccess {
  const baseURL = access.baseURL.replace(/\/+$/, "");
  return access.readToken === undefined ? { baseURL } : { baseURL, readToken: access.readToken };
}

/** TMDB v3 API keys are 32-char hex strings sent via `?api_key=`, whereas v4 Read Access Tokens
 *  are JWTs sent via `Authorization: Bearer`. Detecting 32-hex keys here lets users paste either
 *  credential in Settings without silently 401-falling-back to the caching proxy. */
export function isTmdbV3ApiKey(token: string): boolean {
  return /^[0-9a-f]{32}$/i.test(token.trim());
}

/** Try each access in order; first success wins, all-fail throws. This is the
 *  one chokepoint where user-key → proxy fallback lives.
 *
 *  `deadAccesses` (shared across a provider's lifetime) memoizes which accesses
 *  have already failed so later calls skip them instead of re-paying the cost.
 *  Without it, a user TMDB token whose direct api.themoviedb.org hop is blocked
 *  makes EVERY call (a search fires ~11) re-time-out on that hop before falling
 *  back — the cumulative stall shows as "A server error occurred" (issue #68).
 *  Keyed by baseURL + token (accessKey), so two accesses sharing a host but
 *  carrying different tokens (user key, then env token) are tracked independently
 *  — a failing user key must not skip a still-working env-token access. When every
 *  access is already marked dead the set is left untouched and all are retried
 *  (the prior failures may have been transient) rather than throwing blind. */
async function fetchViaAccessChain(
  accesses: TmdbAccess[],
  path: string,
  query: Record<string, string>,
  fetchJson: TmdbFetchJson,
  deadAccesses?: Set<string>,
): Promise<unknown> {
  let lastError: unknown = new Error("no TMDB access configured");
  let sawTimeout = false;
  let allErrorsWereNotFound = accesses.length > 0;
  // NUL sentinel for a token-less access (undefined) so it never collides with a
  // real (even empty-string) token on the same host — the function treats those
  // distinctly when setting Authorization, and the dead key must too.
  const accessKey = (a: TmdbAccess) => `${a.baseURL}\n${a.readToken === undefined ? "\u0000" : a.readToken}`;
  const isTimeout = (error: unknown): boolean =>
    (error instanceof Error && error.name === "TimeoutError") || /timeout/i.test(String(error));
  const tryOnce = async (list: TmdbAccess[]): Promise<{ ok: true; value: unknown } | { ok: false }> => {
    for (const access of list) {
      const params = new URLSearchParams(query);
      const headers: Record<string, string> = { "Content-Type": "application/json;charset=utf-8" };
      if (access.readToken !== undefined) {
        if (isTmdbV3ApiKey(access.readToken)) {
          params.set("api_key", access.readToken.trim());
        } else {
          headers.Authorization = `Bearer ${access.readToken}`;
        }
      }
      const url = `${access.baseURL}/${path}?${params.toString()}`;
      // Per-hop timeout: the DIRECT api.themoviedb.org hop keeps the fail-fast
      // budget (a GFW-blackholed connection must not stall the chain — #68/#69);
      // any OTHER hop is a proxy we chose on purpose (CF Worker / self-hosted),
      // whose round-trip from a China router measures ~2.4s baseline — live
      // stress-testing (2026-07-02) showed jitter breaching 4.5s and crashing
      // the search page / acquire action, so the proxy gets a patient budget.
      const timeoutMs = access.baseURL.includes("api.themoviedb.org")
        ? TMDB_DIRECT_TIMEOUT_MS
        : TMDB_PROXY_TIMEOUT_MS;
      try {
        const value = await fetchJson(url, { method: "GET", headers, timeoutMs });
        // Self-heal: a hop that answers is not dead — clear any stale mark so
        // later calls go straight through instead of relying on the all-dead
        // retry fallback.
        deadAccesses?.delete(accessKey(access));
        return { ok: true, value };
      } catch (error) {
        lastError = error;
        const notFound = error instanceof TmdbHttpError && error.status === 404;
        if (!notFound) {
          allErrorsWereNotFound = false;
        }
        if (isTimeout(error)) {
          sawTimeout = true;
        }
        // A 404 is this resource's answer, not a dead hop — the access responded.
        if (!notFound) {
          deadAccesses?.add(accessKey(access));
        }
      }
    }
    return { ok: false };
  };
  const live = deadAccesses ? accesses.filter((a) => !deadAccesses.has(accessKey(a))) : accesses;
  const candidates = live.length > 0 ? live : accesses;
  const first = await tryOnce(candidates);
  if (first.ok) {
    return first.value;
  }
  // A timeout is the transient failure mode (network jitter, Worker cold start)
  // — give the FULL chain exactly one more pass before surfacing an error to
  // the page/action. Non-timeout failures (401/404/parse) are deterministic;
  // retrying them only adds latency.
  if (sawTimeout) {
    const second = await tryOnce(accesses);
    if (second.ok) {
      return second.value;
    }
  }
  if (allErrorsWereNotFound) {
    throw new TmdbNotFoundError(`All ${candidates.length} TMDB access(es) returned HTTP 404`);
  }
  throw new Error(`All ${candidates.length} TMDB access(es) failed: ${String(lastError)}`);
}

/** Build the access list from either the new `accesses` or the legacy single
 *  `{readToken, baseURL}` options shape. */
function resolveAccesses(options: {
  accesses?: TmdbAccess[];
  readToken?: string;
  baseURL?: string;
}): TmdbAccess[] {
  if (options.accesses && options.accesses.length > 0) {
    return options.accesses.map(normalizeAccess);
  }
  if (options.readToken !== undefined) {
    return [normalizeAccess({ baseURL: options.baseURL ?? TMDB_DIRECT_BASE_URL, readToken: options.readToken })];
  }
  throw new Error("TmdbMetadataProvider requires `accesses` or `readToken`");
}

export interface TmdbMetadataProviderOptions {
  readToken?: string;
  accesses?: TmdbAccess[];
  baseURL?: string;
  language?: string;
  fetchJson?: TmdbFetchJson;
}

export interface TmdbSearchProviderOptions extends TmdbMetadataProviderOptions {
  maxResults?: number;
  tvDetailsLimit?: number;
  /** Optional custom HTTP text fetcher for Douban / Bangumi ID resolution (tests). */
  externalFetchText?: ExternalTextFetch;
  /** Optional Bangumi Bearer token for higher API rate limits. */
  bangumiAccessToken?: string;
}

export interface TvTrackingTargetInput {
  tmdbId: number;
  mediaType: Extract<MediaType, "tv">;
  seasonNumber: number;
  qualityPreference: string;
  storageDirectoryId?: string;
  metadataProvider: TmdbMetadataProvider;
  now?: Date;
}

export interface PreparedTrackingTarget {
  title: MediaTitle;
  season: TrackedSeason;
  keyword: string;
  /** True when concluded-season trailing undated placeholders were auto-trimmed from totalEpisodes. */
  totalTrimmed?: boolean;
}

interface TmdbTvDetails {
  id: number;
  name: string;
  original_name: string;
  first_air_date: string;
  number_of_episodes: number;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  status?: string;
  last_episode_to_air?: {
    season_number?: number;
    episode_number?: number;
  } | null;
  next_episode_to_air?: {
    season_number?: number;
    episode_number?: number;
  } | null;
  seasons?: Array<{
    season_number?: number;
    episode_count?: number;
  }>;
  genres: number[];
  origin_country: string[];
  localized_aliases?: string[];
}

interface TmdbSeasonDetails {
  season_number: number;
  episodes?: Array<{
    episode_number?: number;
    air_date?: string | null;
    name?: string;
  }>;
}

interface TmdbEpisodeGroupSummary {
  id: string;
  type?: number;
}

interface TmdbEpisodeGroupEpisode {
  order?: number;
  air_date?: string | null;
}

interface TmdbEpisodeGroupSubgroup {
  name: string;
  order?: number;
  episodes: TmdbEpisodeGroupEpisode[];
}

interface TmdbEpisodeGroupDetails {
  type?: number;
  groups: TmdbEpisodeGroupSubgroup[];
}

interface TmdbMovieDetails {
  id: number;
  title: string;
  original_title: string;
  release_date: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  genres: number[];
  origin_country: string[];
  localized_aliases?: string[];
}

export class TmdbMetadataProvider {
  private readonly accesses: TmdbAccess[];
  private readonly language: string;
  private readonly fetchJson: TmdbFetchJson;
  /** Per-instance memo of accesses that already failed (issue #68): skip them on
   *  later calls so a blocked direct hop isn't re-probed once per TMDB request. */
  private readonly deadAccesses = new Set<string>();

  constructor(options: TmdbMetadataProviderOptions) {
    this.accesses = resolveAccesses(options);
    this.language = options.language ?? "zh-CN";
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
  }

  async getTvDetails(tmdbId: number): Promise<TmdbTvDetails> {
    return parseTvDetails(
      await this.get(`tv/${tmdbId}`, {
        language: this.language,
        append_to_response: "alternative_titles,translations",
      }),
    );
  }

  async getTvSeason(tmdbId: number, seasonNumber: number): Promise<TmdbSeasonDetails> {
    return parseSeasonDetails(
      await this.get(`tv/${tmdbId}/season/${seasonNumber}`, {
        language: this.language,
      }),
    );
  }

  async getTvEpisodeGroups(tmdbId: number): Promise<TmdbEpisodeGroupSummary[]> {
    return parseEpisodeGroupSummaries(
      await this.get(`tv/${tmdbId}/episode_groups`, {
        language: this.language,
      }),
    );
  }

  async getTvEpisodeGroup(groupId: string): Promise<TmdbEpisodeGroupDetails> {
    return parseEpisodeGroupDetails(
      await this.get(`tv/episode_group/${encodeURIComponent(groupId)}`, {
        language: this.language,
      }),
    );
  }

  async getMovieDetails(tmdbId: number): Promise<TmdbMovieDetails> {
    return parseMovieDetails(
      await this.get(`movie/${tmdbId}`, {
        language: this.language,
        append_to_response: "alternative_titles,translations",
      }),
    );
  }

  async getMovieEnrichment(tmdbId: number): Promise<TmdbTitleEnrichment> {
    const raw = await this.get(`movie/${tmdbId}`, {
      language: this.language,
      append_to_response: "credits",
    });
    return parseTitleEnrichment(raw, "movie");
  }

  async getTvEnrichment(tmdbId: number): Promise<TmdbTitleEnrichment> {
    const raw = await this.get(`tv/${tmdbId}`, {
      language: this.language,
      append_to_response: "credits",
    });
    return parseTitleEnrichment(raw, "tv");
  }

  async getTvSeasonEnrichment(tmdbId: number, seasonNumber: number): Promise<TmdbSeasonEnrichment> {
    const raw = await this.get(`tv/${tmdbId}/season/${seasonNumber}`, {
      language: this.language,
    });
    return parseSeasonEnrichment(raw, seasonNumber);
  }

  private async get(path: string, query: Record<string, string>): Promise<unknown> {
    return fetchViaAccessChain(this.accesses, path, query, this.fetchJson, this.deadAccesses);
  }
}

export class TmdbSearchProvider implements MediaSearchProvider {
  private readonly accesses: TmdbAccess[];
  private readonly language: string;
  private readonly fetchJson: TmdbFetchJson;
  /** Per-instance memo of accesses that already failed (issue #68): skip them on
   *  later calls so a blocked direct hop isn't re-probed once per TMDB request. */
  private readonly deadAccesses = new Set<string>();
  private readonly maxResults: number;
  private readonly tvDetailsLimit: number;
  private readonly externalFetchText?: ExternalTextFetch;
  private readonly bangumiAccessToken?: string;

  constructor(options: TmdbSearchProviderOptions) {
    this.accesses = resolveAccesses(options);
    this.language = options.language ?? "zh-CN";
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.maxResults = options.maxResults ?? 10;
    this.tvDetailsLimit = options.tvDetailsLimit ?? this.maxResults;
    if (options.externalFetchText) {
      this.externalFetchText = options.externalFetchText;
    }
    if (options.bangumiAccessToken) {
      this.bangumiAccessToken = options.bangumiAccessToken;
    }
  }

  async searchMedia(input: { query: string }): Promise<MediaSearchCandidate[]> {
    const query = normalizeTitle(input.query);
    if (!query) {
      return [];
    }

    const externalId = parseExternalIdQuery(query);
    if (externalId) {
      return this.searchByExternalId(externalId);
    }

    const response = await this.get("search/multi", {
      query,
      include_adult: "false",
      language: this.language,
      page: "1",
    });
    return this.buildCandidatesFromSearchResults(parseSearchResults(response).slice(0, this.maxResults));
  }

  private async searchByExternalId(ext: ExternalIdQuery): Promise<MediaSearchCandidate[]> {
    if (ext.source === "tmdb") {
      return this.lookupByTmdbId(Number(ext.id), ext.mediaHint);
    }
    if (ext.source === "imdb") {
      return this.lookupByTmdbFind(ext.id, "imdb_id", ext.mediaHint);
    }
    if (ext.source === "tvdb") {
      return this.lookupByTmdbFind(ext.id, "tvdb_id", ext.mediaHint);
    }
    if (ext.source === "douban") {
      const hint = await resolveDoubanSubjectHint(ext.id, {
        ...(this.externalFetchText ? { fetchText: this.externalFetchText } : {}),
      });
      return hint ? this.resolveExternalSubjectHint(hint) : [];
    }
    if (ext.source === "bangumi") {
      const hint = await resolveBangumiSubjectHint(ext.id, {
        ...(this.externalFetchText ? { fetchText: this.externalFetchText } : {}),
        ...(this.bangumiAccessToken ? { accessToken: this.bangumiAccessToken } : {}),
      });
      return hint ? this.resolveExternalSubjectHint(hint) : [];
    }
    return [];
  }

  private async lookupByTmdbId(
    tmdbId: number,
    mediaHint?: "movie" | "tv",
  ): Promise<MediaSearchCandidate[]> {
    if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return [];
    const types: Array<"tv" | "movie"> =
      mediaHint === "movie" ? ["movie"] : mediaHint === "tv" ? ["tv"] : ["tv", "movie"];

    const settled = await Promise.allSettled(
      types.map(async (type): Promise<MediaSearchCandidate | null> => {
        try {
          if (type === "tv") {
            const details = await this.getTvDetails(tmdbId);
            return tvDetailsToSearchCandidate(details);
          }
          const details = await this.getMovieDetails(tmdbId);
          return movieDetailsToSearchCandidate(details);
        } catch (error) {
          if (error instanceof TmdbNotFoundError) return null;
          throw error;
        }
      }),
    );

    const candidates: MediaSearchCandidate[] = [];
    let firstFatalError: unknown = null;
    for (const entry of settled) {
      if (entry.status === "fulfilled") {
        if (entry.value) candidates.push(entry.value);
      } else if (firstFatalError === null) {
        firstFatalError = entry.reason;
      }
    }
    if (candidates.length === 0 && firstFatalError !== null) {
      throw firstFatalError;
    }
    return candidates;
  }

  private async lookupByTmdbFind(
    externalId: string,
    externalSource: "imdb_id" | "tvdb_id",
    mediaHint?: "movie" | "tv",
  ): Promise<MediaSearchCandidate[]> {
    const raw = await this.get(`find/${encodeURIComponent(externalId)}`, {
      external_source: externalSource,
      language: this.language,
    });
    const parsed = parseFindResults(raw, mediaHint);
    return this.buildCandidatesFromSearchResults(parsed.slice(0, this.maxResults));
  }

  private async resolveExternalSubjectHint(
    hint: ExternalSubjectHint,
  ): Promise<MediaSearchCandidate[]> {
    if (hint.imdbId) {
      try {
        const byImdb = await this.lookupByTmdbFind(hint.imdbId, "imdb_id", hint.mediaHint);
        if (byImdb.length > 0) return byImdb;
      } catch {
        // Fall through to title+year lookup if /find failed.
      }
    }

    const searchQueries: string[] = [];
    const seenQuery = new Set<string>();
    const addQuery = (q: string | undefined) => {
      const clean = q?.trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seenQuery.has(key)) return;
      seenQuery.add(key);
      searchQueries.push(clean);
    };
    addQuery(hint.title);
    addQuery(hint.originalTitle);
    for (const alias of hint.aliases ?? []) {
      if (searchQueries.length >= 3) break;
      addQuery(alias);
    }

    const collected: TmdbSearchResult[] = [];
    const seenResult = new Set<string>();
    for (const q of searchQueries) {
      const endpoint =
        hint.mediaHint === "movie"
          ? "search/movie"
          : hint.mediaHint === "tv"
            ? "search/tv"
            : "search/multi";
      const params: Record<string, string> = {
        query: q,
        include_adult: "false",
        language: this.language,
        page: "1",
      };
      const raw = await this.get(endpoint, params);
      const forcedType = hint.mediaHint;
      for (const item of parseSearchResults(raw, forcedType)) {
        const key = `${item.media_type}:${item.id}`;
        if (seenResult.has(key)) continue;
        seenResult.add(key);
        collected.push(item);
      }
      if (collected.length >= this.maxResults) break;
    }

    const ranked = rankExternalHintResults(collected, hint).slice(0, this.maxResults);
    return this.buildCandidatesFromSearchResults(ranked);
  }

  private async buildCandidatesFromSearchResults(
    results: readonly TmdbSearchResult[],
  ): Promise<MediaSearchCandidate[]> {
    const candidates: MediaSearchCandidate[] = [];
    let tvDetailsRequests = 0;
    let movieDetailsRequests = 0;

    for (const result of results) {
      if (result.media_type === "movie") {
        let details: TmdbMovieDetails | null = null;
        if (
          titleNeedsChineseLocalization(result.title) &&
          movieDetailsRequests < this.tvDetailsLimit
        ) {
          movieDetailsRequests += 1;
          details = await this.getMovieDetails(result.id).catch(() => null);
        }
        candidates.push(movieSearchCandidate(result, details));
      }

      if (result.media_type === "tv") {
        const details =
          tvDetailsRequests < this.tvDetailsLimit ? await this.getTvDetails(result.id) : null;
        tvDetailsRequests += details ? 1 : 0;
        candidates.push(tvSearchCandidate(result, details));
      }
    }

    return candidates;
  }

  private async getTvDetails(tmdbId: number): Promise<TmdbTvDetails> {
    return parseTvDetails(
      await this.get(`tv/${tmdbId}`, {
        language: this.language,
        append_to_response: "alternative_titles,translations",
      }),
    );
  }

  private async getMovieDetails(tmdbId: number): Promise<TmdbMovieDetails> {
    return parseMovieDetails(
      await this.get(`movie/${tmdbId}`, {
        language: this.language,
        append_to_response: "alternative_titles,translations",
      }),
    );
  }

  private async get(path: string, query: Record<string, string>): Promise<unknown> {
    return fetchViaAccessChain(this.accesses, path, query, this.fetchJson, this.deadAccesses);
  }
}

export function createTmdbMetadataProvider(
  accesses: TmdbAccess[],
  opts: { language?: string; fetchJson?: TmdbFetchJson } = {},
): TmdbMetadataProvider {
  return new TmdbMetadataProvider({ accesses, ...opts });
}

export function createTmdbSearchProvider(
  accesses: TmdbAccess[],
  opts: {
    language?: string;
    fetchJson?: TmdbFetchJson;
    maxResults?: number;
    tvDetailsLimit?: number;
    externalFetchText?: ExternalTextFetch;
    bangumiAccessToken?: string;
  } = {},
): TmdbSearchProvider {
  return new TmdbSearchProvider({ accesses, ...opts });
}

/** Fetch an arbitrary TMDB list path (e.g. trending/discover) through the same
 *  user-key → proxy access chain every provider uses — the single chokepoint for
 *  fallback + timeout + dead-access memoization. Returns the raw parsed body
 *  (typically `{ results: [...] }`); callers map it. Lives here (not in apps/web)
 *  because defaultFetchJson is module-private and the fallback logic must not be
 *  duplicated. */
export async function fetchTmdbList(
  accesses: TmdbAccess[],
  path: string,
  query: Record<string, string> = {},
  opts: { fetchJson?: TmdbFetchJson } = {},
): Promise<unknown> {
  return fetchViaAccessChain(accesses, path, query, opts.fetchJson ?? defaultFetchJson);
}

export function createTmdbMetadataProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): TmdbMetadataProvider {
  const readToken = env.TMDB_READ_TOKEN;
  if (!readToken) {
    throw new Error("TMDB_READ_TOKEN is required to create TmdbMetadataProvider");
  }
  return new TmdbMetadataProvider({ readToken });
}

export function createTmdbSearchProviderFromEnv(env: NodeJS.ProcessEnv = process.env): TmdbSearchProvider {
  const readToken = env.TMDB_READ_TOKEN;
  if (!readToken) {
    throw new Error("TMDB_READ_TOKEN is required to create TmdbSearchProvider");
  }
  return new TmdbSearchProvider({ readToken });
}

export async function prepareTrackingTarget(input: TvTrackingTargetInput): Promise<PreparedTrackingTarget> {
  const [detailsResult, seasonResult] = await Promise.allSettled([
    input.metadataProvider.getTvDetails(input.tmdbId),
    input.metadataProvider.getTvSeason(input.tmdbId, input.seasonNumber),
  ]);
  if (detailsResult.status === "rejected") {
    throw detailsResult.reason;
  }
  const details = detailsResult.value;
  let seasonDetails: TmdbSeasonDetails;
  if (seasonResult.status === "fulfilled") {
    seasonDetails = seasonResult.value;
  } else if (
    seasonResult.reason instanceof TmdbNotFoundError &&
    !(details.seasons ?? []).some((season) => season.season_number === input.seasonNumber)
  ) {
    seasonDetails = await seasonFromEpisodeGroupFallback({
      metadataProvider: input.metadataProvider,
      tmdbId: input.tmdbId,
      seasonNumber: input.seasonNumber,
      originalError: seasonResult.reason,
    });
  } else {
    throw seasonResult.reason;
  }
  const titleId = `tmdb_tv_${details.id}`;
  const title = normalizeTitle(details.name);
  const now = input.now ?? new Date();
  const totalInfo = totalEpisodesForSeason(details, seasonDetails, input.seasonNumber, now);
  // 手写季布局（season-layout.ts）：TMDB 季集数被占位集撑大时（现在就出发 S3=47 / S4=51，
  // 真实正片只到 E20），建季就收回到正片集数，否则从第一天起就是「缺 26 集 + 永远追更中」。
  const layout = clampSeasonToLayout({
    tmdbId: details.id,
    seasonNumber: input.seasonNumber,
    totalEpisodes: totalInfo.totalEpisodes,
    latestAiredEpisode: latestAiredEpisodeForSeason(
      details,
      seasonDetails,
      input.seasonNumber,
      now,
    ),
  });
  const totalEpisodes = layout.totalEpisodes;
  const latestAiredEpisode = layout.latestAiredEpisode;
  const latestAiredSource: LatestAiredSource = "metadata";

  return {
    ...(totalInfo.trimmed ? { totalTrimmed: true } : {}),
    title: {
      id: titleId,
      tmdbId: details.id,
      type: tvMediaType(details),
      originCountries: details.origin_country,
      title,
      originalTitle: normalizeTitle(details.original_name) || title,
      year: yearFromDate(details.first_air_date),
      aliases: aliasList(title, details.original_name, details.localized_aliases),
      posterPath: details.poster_path,
      backdropPath: details.backdrop_path,
      overview: details.overview,
    },
    season: {
      id: `${titleId}_s${input.seasonNumber}`,
      mediaTitleId: titleId,
      seasonNumber: input.seasonNumber,
      // A freshly-tracked season has obtained NOTHING yet, so it starts "active"
      // (has episodes to acquire) even for a 完结/fully-aired show. The bridge
      // graduates it to "completed" only once actually fully obtained; marking it
      // completed at track time made the patrol skip 完结剧-with-gaps forever.
      status: "active",
      qualityPreference: input.qualityPreference,
      storageDirectoryId: input.storageDirectoryId ?? "",
      totalEpisodes,
      latestAiredEpisode,
      latestAiredSource,
    },
    // Quality preference NEVER enters the keyword (search-methodology law): it
    // filters out title matches and drifts to same-quality wrong works. Quality
    // is post-recall selection guidance (getQualityGuidance), not a search term.
    keyword: title,
  };
}

async function seasonFromEpisodeGroupFallback(input: {
  metadataProvider: TmdbMetadataProvider;
  tmdbId: number;
  seasonNumber: number;
  originalError: TmdbNotFoundError;
}): Promise<TmdbSeasonDetails> {
  // Fetch failures propagate as themselves: a transient error must not read as "this season is gone".
  const summaries = await input.metadataProvider.getTvEpisodeGroups(input.tmdbId);
  const groupDetails = await Promise.all(
    summaries.map(async (summary) => ({ summary, details: await input.metadataProvider.getTvEpisodeGroup(summary.id) })),
  );
  const preferredTypes = new Set([1, 6, 7]);
  // Match by name only: a subgroup's order is its position in the group (a Specials subgroup shifts it),
  // so it cannot identify a season on its own.
  const matches = groupDetails.flatMap(({ summary, details }) =>
    details.groups
      .filter((group) => seasonGroupNameMatches(group.name, input.seasonNumber))
      .map((group) => ({ group, preferred: preferredTypes.has(summary.type ?? details.type ?? 0) })),
  );
  const preferredMatches = matches.filter((match) => match.preferred);
  const selected = preferredMatches.length > 0 ? preferredMatches : matches;
  if (selected.length !== 1) {
    throw input.originalError;
  }
  const episodes = [...selected[0]!.group.episodes]
    .sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER))
    .map((episode, index) => ({ episode_number: index + 1, air_date: episode.air_date ?? null }));
  return { season_number: input.seasonNumber, episodes };
}

function seasonGroupNameMatches(name: string, seasonNumber: number): boolean {
  return new RegExp(`^season\\s*${seasonNumber}$`, "i").test(name) ||
    new RegExp(`^第\\s*${seasonNumber}\\s*季$`).test(name);
}

export interface PreparedMovieTarget {
  title: MediaTitle;
  keyword: string;
}

/** "获取电影" prepare step: one TMDB movie details call → a movie MediaTitle. */
export async function prepareMovieTarget(input: {
  tmdbId: number;
  qualityPreference: string;
  metadataProvider: TmdbMetadataProvider;
}): Promise<PreparedMovieTarget> {
  const details = await input.metadataProvider.getMovieDetails(input.tmdbId);
  const titleId = `tmdb_movie_${details.id}`;
  const title = normalizeTitle(details.title);
  return {
    title: {
      id: titleId,
      tmdbId: details.id,
      type: classifyMediaType({
        baseType: "movie",
        genreIds: details.genres,
        originCountries: details.origin_country,
      }),
      // Carried so the movie agent can skip the 中文 subtitle floor for 国产片
      // (CN-origin = natively Chinese-spoken; details.origin_country is mapped from
      // the movie's production_countries). Search itself stays origin-independent.
      originCountries: details.origin_country,
      title,
      originalTitle: normalizeTitle(details.original_title) || title,
      year: yearFromDate(details.release_date),
      releaseDate: details.release_date || null,
      aliases: aliasList(title, details.original_title, details.localized_aliases),
      posterPath: details.poster_path,
      backdropPath: details.backdrop_path,
      overview: details.overview,
    },
    // Bare title only — the agent owns keyword variation (year, quality,
    // original title) to maximize coverage. Quality is a preference it applies,
    // not a hardcoded filter baked into the search.
    keyword: title,
  };
}

export interface PreparedSeriesTarget {
  title: MediaTitle;
  seasons: Array<{ seasonNumber: number; totalEpisodes: number; latestAiredEpisode: number }>;
  keyword: string;
}

/**
 * Title-level prepare step for "获取全剧": one TMDB details call yields every
 * season's shape and the latest-aired cursor. Specials (season 0) are
 * excluded; seasons after the cursor's season have zero aired episodes.
 */
export async function prepareSeriesTarget(input: {
  tmdbId: number;
  qualityPreference: string;
  metadataProvider: TmdbMetadataProvider;
}): Promise<PreparedSeriesTarget> {
  const details = await input.metadataProvider.getTvDetails(input.tmdbId);
  const titleId = `tmdb_tv_${details.id}`;
  const title = normalizeTitle(details.name);
  const lastAiredSeason = details.last_episode_to_air?.season_number ?? 0;
  const lastAiredEpisode = details.last_episode_to_air?.episode_number ?? 0;

  const seasons = (details.seasons ?? [])
    .map((season) => ({
      seasonNumber: season.season_number ?? 0,
      totalEpisodes: season.episode_count ?? 0,
    }))
    .filter((season) => season.seasonNumber > 0 && season.totalEpisodes > 0)
    .sort((left, right) => left.seasonNumber - right.seasonNumber)
    .map((season) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.totalEpisodes,
      latestAiredEpisode:
        season.seasonNumber < lastAiredSeason
          ? season.totalEpisodes
          : season.seasonNumber === lastAiredSeason
            ? lastAiredEpisode
            : 0,
    }));
  if (seasons.length === 0) {
    throw new Error(`TMDB tv/${input.tmdbId} exposes no seasons with episodes`);
  }

  return {
    title: {
      id: titleId,
      tmdbId: details.id,
      type: tvMediaType(details),
      originCountries: details.origin_country,
      title,
      originalTitle: normalizeTitle(details.original_name) || title,
      year: yearFromDate(details.first_air_date),
      aliases: aliasList(title, details.original_name, details.localized_aliases),
      posterPath: details.poster_path,
      backdropPath: details.backdrop_path,
      overview: details.overview,
    },
    seasons,
    // Quality preference NEVER enters the keyword (search-methodology law): it
    // filters out title matches and drifts to same-quality wrong works. Quality
    // is post-recall selection guidance (getQualityGuidance), not a search term.
    keyword: title,
  };
}

/** Per-request timeout for the DIRECT api.themoviedb.org hop. A blocked direct
 *  connection otherwise hangs on the platform default (~10s+), and a search fires
 *  many hops in series — the cumulative stall is what surfaced as a server error
 *  in issue #68. Bounding it lets the access chain fail over to the proxy
 *  well within the page's render budget. TMDB itself answers in well under a second. */
const TMDB_DIRECT_TIMEOUT_MS = 4500;
/** Per-request timeout for PROXY hops (CF Worker / self-hosted). Deliberately
 *  patient: from a China router the Worker round-trip measures ~2.4s baseline,
 *  and live stress-testing (2026-07-02) saw jitter breach 4.5s twice — crashing
 *  the search page and silently dropping an acquire action. A proxy is the LAST
 *  hop in the chain, so patience here delays only the error path, not a fallback. */
const TMDB_PROXY_TIMEOUT_MS = 12000;

async function defaultFetchJson(url: string, init: TmdbFetchInit): Promise<unknown> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    signal: AbortSignal.timeout(init.timeoutMs ?? TMDB_DIRECT_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new TmdbHttpError(`TMDB request failed with HTTP ${response.status}`, response.status);
  }
  return response.json();
}

function parseAlternativeTitles(value: unknown): TmdbAlternativeTitle[] {
  if (!isRecord(value)) return [];
  const rawList = Array.isArray(value["titles"])
    ? value["titles"]
    : Array.isArray(value["results"])
      ? value["results"]
      : [];
  const out: TmdbAlternativeTitle[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const country = stringValue(item["iso_3166_1"]).trim();
    const title = stringValue(item["title"]).trim();
    if (country && title) {
      out.push({ country, title });
    }
  }
  return out;
}

function parseTranslations(value: unknown): TmdbTranslation[] {
  if (!isRecord(value) || !Array.isArray(value["translations"])) return [];
  const out: TmdbTranslation[] = [];
  for (const item of value["translations"]) {
    if (!isRecord(item)) continue;
    const country = stringValue(item["iso_3166_1"]).trim();
    const language = stringValue(item["iso_639_1"]).trim();
    const data = isRecord(item["data"]) ? item["data"] : null;
    const title = data ? (stringValue(data["title"]).trim() || stringValue(data["name"]).trim()) : "";
    if (language && title) {
      out.push({ country, language, title });
    }
  }
  return out;
}

function parseTvDetails(value: unknown): TmdbTvDetails {
  if (!isRecord(value)) {
    throw new Error("TMDB TV details response must be an object");
  }
  const localized = resolveLocalizedTmdbTitle({
    title: stringValue(value["name"]),
    originalTitle: stringValue(value["original_name"]),
    alternatives: parseAlternativeTitles(value["alternative_titles"]),
    translations: parseTranslations(value["translations"]),
  });
  return {
    id: numberValue(value["id"]),
    name: localized.title,
    original_name: localized.originalTitle,
    first_air_date: stringValue(value["first_air_date"]),
    number_of_episodes: numberValue(value["number_of_episodes"]),
    overview: stringValue(value["overview"]),
    poster_path: optionalStringOrNull(value["poster_path"]),
    backdrop_path: optionalStringOrNull(value["backdrop_path"]),
    ...(typeof value["status"] === "string" ? { status: value["status"] } : {}),
    last_episode_to_air: isRecord(value["last_episode_to_air"])
      ? optionalEpisodePointer(value["last_episode_to_air"])
      : null,
    next_episode_to_air: isRecord(value["next_episode_to_air"])
      ? optionalEpisodePointer(value["next_episode_to_air"])
      : null,
    seasons: Array.isArray(value["seasons"])
      ? value["seasons"].filter(isRecord).map(optionalSeasonSummary)
      : [],
    genres: Array.isArray(value["genres"])
      ? value["genres"]
          .filter(isRecord)
          .map((genre) => optionalNumberValue(genre["id"]))
          .filter((id): id is number => id !== undefined)
      : [],
    origin_country: Array.isArray(value["origin_country"])
      ? value["origin_country"].filter((country): country is string => typeof country === "string")
      : [],
    localized_aliases: localized.aliases,
  };
}

function parseMovieDetails(value: unknown): TmdbMovieDetails {
  if (!isRecord(value)) {
    throw new Error("TMDB movie details response must be an object");
  }
  const localized = resolveLocalizedTmdbTitle({
    title: stringValue(value["title"]),
    originalTitle: stringValue(value["original_title"]),
    alternatives: parseAlternativeTitles(value["alternative_titles"]),
    translations: parseTranslations(value["translations"]),
  });
  return {
    id: numberValue(value["id"]),
    title: localized.title,
    original_title: localized.originalTitle,
    release_date: stringValue(value["release_date"]),
    overview: stringValue(value["overview"]),
    poster_path: optionalStringOrNull(value["poster_path"]),
    backdrop_path: optionalStringOrNull(value["backdrop_path"]),
    genres: Array.isArray(value["genres"])
      ? value["genres"]
          .filter(isRecord)
          .map((genre) => optionalNumberValue(genre["id"]))
          .filter((id): id is number => id !== undefined)
      : [],
    // Movies expose production_countries rather than origin_country.
    origin_country: Array.isArray(value["production_countries"])
      ? value["production_countries"]
          .filter(isRecord)
          .map((country) => country["iso_3166_1"])
          .filter((code): code is string => typeof code === "string")
      : [],
    localized_aliases: localized.aliases,
  };
}

function parseSeasonDetails(value: unknown): TmdbSeasonDetails {
  if (!isRecord(value)) {
    throw new Error("TMDB season response must be an object");
  }
  return {
    season_number: numberValue(value["season_number"]),
    episodes: Array.isArray(value["episodes"])
      ? value["episodes"].filter(isRecord).map(optionalSeasonEpisode)
      : [],
  };
}

function parseEpisodeGroupSummaries(value: unknown): TmdbEpisodeGroupSummary[] {
  if (!isRecord(value) || !Array.isArray(value["results"])) {
    return [];
  }
  return value["results"].filter(isRecord).flatMap((entry) => {
    const id = typeof entry["id"] === "string" ? entry["id"] : "";
    if (!id) return [];
    const type = optionalNumberValue(entry["type"]);
    return [{ id, ...(type === undefined ? {} : { type }) }];
  });
}

function parseEpisodeGroupDetails(value: unknown): TmdbEpisodeGroupDetails {
  if (!isRecord(value)) {
    return { groups: [] };
  }
  const groups = Array.isArray(value["groups"])
    ? value["groups"].filter(isRecord).map((group) => {
        const order = optionalNumberValue(group["order"]);
        return {
          name: stringValue(group["name"]),
          ...(order === undefined ? {} : { order }),
          episodes: Array.isArray(group["episodes"])
            ? group["episodes"].filter(isRecord).map((episode) => {
                const episodeOrder = optionalNumberValue(episode["order"]);
                return {
                  ...(episodeOrder === undefined ? {} : { order: episodeOrder }),
                  air_date: typeof episode["air_date"] === "string" ? episode["air_date"] : null,
                };
              })
            : [],
        };
      })
    : [];
  const type = optionalNumberValue(value["type"]);
  return { groups, ...(type === undefined ? {} : { type }) };
}

type TmdbSearchResult =
  | {
      id: number;
      media_type: "movie";
      title: string;
      original_title: string;
      release_date: string;
      overview: string;
      poster_path: string | null;
      backdrop_path: string | null;
    }
  | {
      id: number;
      media_type: "tv";
      name: string;
      original_name: string;
      first_air_date: string;
      overview: string;
      poster_path: string | null;
      backdrop_path: string | null;
    };

function parseSearchResults(
  value: unknown,
  forcedMediaType?: "movie" | "tv",
): TmdbSearchResult[] {
  if (!isRecord(value)) {
    throw new Error("TMDB search response must be an object");
  }
  if (!Array.isArray(value["results"])) {
    return [];
  }
  return value["results"]
    .filter(isRecord)
    .flatMap((entry) => optionalSearchResult(entry, forcedMediaType));
}

function parseFindResults(
  value: unknown,
  mediaHint?: "movie" | "tv",
): TmdbSearchResult[] {
  if (!isRecord(value)) {
    throw new Error("TMDB find response must be an object");
  }
  const movies = Array.isArray(value["movie_results"])
    ? value["movie_results"]
        .filter(isRecord)
        .flatMap((entry) => optionalSearchResult(entry, "movie"))
    : [];
  const tv = Array.isArray(value["tv_results"])
    ? value["tv_results"]
        .filter(isRecord)
        .flatMap((entry) => optionalSearchResult(entry, "tv"))
    : [];
  return mediaHint === "tv" ? [...tv, ...movies] : [...movies, ...tv];
}

function rankExternalHintResults(
  results: readonly TmdbSearchResult[],
  hint: ExternalSubjectHint,
): TmdbSearchResult[] {
  const targets = [hint.title, hint.originalTitle, ...(hint.aliases ?? [])]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());

  const score = (item: TmdbSearchResult): number => {
    let s = 0;
    if (hint.mediaHint && item.media_type === hint.mediaHint) s += 30;
    const itemTitle = (item.media_type === "movie" ? item.title : item.name).trim().toLowerCase();
    const itemOrig = (item.media_type === "movie" ? item.original_title : item.original_name).trim().toLowerCase();
    if (targets.includes(itemTitle) || (itemOrig && targets.includes(itemOrig))) {
      s += 50;
    } else if (targets.some((t) => itemTitle.includes(t) || t.includes(itemTitle))) {
      s += 20;
    }
    const itemYear = yearFromDate(item.media_type === "movie" ? item.release_date : item.first_air_date);
    if (hint.year && itemYear > 0) {
      const diff = Math.abs(hint.year - itemYear);
      if (diff === 0) s += 40;
      else if (diff === 1) s += 20;
      else if (diff >= 3) s -= 20;
    }
    return s;
  };

  return [...results].sort((a, b) => score(b) - score(a));
}

function optionalSearchResult(
  value: Record<string, unknown>,
  forcedMediaType?: "movie" | "tv",
): TmdbSearchResult[] {
  const mediaType = forcedMediaType ?? value["media_type"];
  if (mediaType === "movie") {
    const title = normalizeTitle(stringValue(value["title"]));
    if (!title) {
      return [];
    }
    return [
      {
        id: numberValue(value["id"]),
        media_type: "movie",
        title,
        original_title: stringValue(value["original_title"]),
        release_date: stringValue(value["release_date"]),
        overview: stringValue(value["overview"]),
        poster_path: optionalStringOrNull(value["poster_path"]),
        backdrop_path: optionalStringOrNull(value["backdrop_path"]),
      },
    ];
  }
  if (mediaType === "tv") {
    const name = normalizeTitle(stringValue(value["name"]));
    if (!name) {
      return [];
    }
    return [
      {
        id: numberValue(value["id"]),
        media_type: "tv",
        name,
        original_name: stringValue(value["original_name"]),
        first_air_date: stringValue(value["first_air_date"]),
        overview: stringValue(value["overview"]),
        poster_path: optionalStringOrNull(value["poster_path"]),
        backdrop_path: optionalStringOrNull(value["backdrop_path"]),
      },
    ];
  }
  return [];
}

function tvSearchCandidate(result: Extract<TmdbSearchResult, { media_type: "tv" }>, details: TmdbTvDetails | null): MediaSearchCandidate {
  const rawTitle = normalizeTitle(result.name);
  const title =
    details?.name && titleNeedsChineseLocalization(rawTitle) ? normalizeTitle(details.name) : rawTitle;
  const originalTitle = normalizeTitle(details?.original_name || result.original_name) || title;
  return {
    tmdbId: result.id,
    mediaType: "tv",
    title,
    originalTitle,
    year: yearFromDate(result.first_air_date),
    overview: result.overview || details?.overview || "",
    posterPath: result.poster_path ?? details?.poster_path ?? null,
    backdropPath: result.backdrop_path ?? details?.backdrop_path ?? null,
    seasons: details ? searchSeasonsFromTvDetails(details) : [],
  };
}

function movieSearchCandidate(
  result: Extract<TmdbSearchResult, { media_type: "movie" }>,
  details: TmdbMovieDetails | null = null,
): MediaSearchCandidate {
  const rawTitle = normalizeTitle(result.title);
  const title =
    details?.title && titleNeedsChineseLocalization(rawTitle) ? normalizeTitle(details.title) : rawTitle;
  const originalTitle = normalizeTitle(details?.original_title || result.original_title) || title;
  return {
    tmdbId: result.id,
    mediaType: "movie",
    title,
    originalTitle,
    year: yearFromDate(result.release_date),
    releaseDate: result.release_date || details?.release_date || null,
    overview: result.overview || details?.overview || "",
    posterPath: result.poster_path ?? details?.poster_path ?? null,
    backdropPath: result.backdrop_path ?? details?.backdrop_path ?? null,
    seasons: [],
  };
}

function tvDetailsToSearchCandidate(details: TmdbTvDetails): MediaSearchCandidate {
  const title = normalizeTitle(details.name);
  return {
    tmdbId: details.id,
    mediaType: "tv",
    title,
    originalTitle: normalizeTitle(details.original_name) || title,
    year: yearFromDate(details.first_air_date),
    overview: details.overview,
    posterPath: details.poster_path,
    backdropPath: details.backdrop_path,
    seasons: searchSeasonsFromTvDetails(details),
  };
}

function movieDetailsToSearchCandidate(details: TmdbMovieDetails): MediaSearchCandidate {
  const title = normalizeTitle(details.title);
  return {
    tmdbId: details.id,
    mediaType: "movie",
    title,
    originalTitle: normalizeTitle(details.original_title) || title,
    year: yearFromDate(details.release_date),
    releaseDate: details.release_date || null,
    overview: details.overview,
    posterPath: details.poster_path,
    backdropPath: details.backdrop_path,
    seasons: [],
  };
}

function searchSeasonsFromTvDetails(details: TmdbTvDetails): MediaSearchCandidate["seasons"] {
  return (details.seasons ?? [])
    // Same filter as prepareSeriesTarget: a real season (not specials) that
    // actually HAS episodes. An announced-but-empty season (episode_count 0)
    // must not be offered for acquisition — it would only ever be no_coverage,
    // and it made the card show "共 2 季" while the detail page showed 1.
    .filter((season) => (season.season_number ?? 0) > 0 && (season.episode_count ?? 0) > 0)
    .map((season) => {
      const seasonNumber = season.season_number ?? 0;
      const episodeCount = season.episode_count ?? 0;
      const latestAiredEpisode =
        details.last_episode_to_air?.season_number === seasonNumber
          ? details.last_episode_to_air.episode_number ?? 0
          : episodeCount;
      return {
        seasonNumber,
        episodeCount,
        latestAiredEpisode: Math.min(episodeCount, latestAiredEpisode),
      };
    });
}

function optionalEpisodePointer(value: Record<string, unknown>): {
  season_number?: number;
  episode_number?: number;
} {
  const pointer: {
    season_number?: number;
    episode_number?: number;
  } = {};
  const seasonNumber = optionalNumberValue(value["season_number"]);
  if (seasonNumber !== undefined) {
    pointer.season_number = seasonNumber;
  }
  const episodeNumber = optionalNumberValue(value["episode_number"]);
  if (episodeNumber !== undefined) {
    pointer.episode_number = episodeNumber;
  }
  return pointer;
}

function optionalSeasonSummary(value: Record<string, unknown>): {
  season_number?: number;
  episode_count?: number;
} {
  const summary: {
    season_number?: number;
    episode_count?: number;
  } = {};
  const seasonNumber = optionalNumberValue(value["season_number"]);
  if (seasonNumber !== undefined) {
    summary.season_number = seasonNumber;
  }
  const episodeCount = optionalNumberValue(value["episode_count"]);
  if (episodeCount !== undefined) {
    summary.episode_count = episodeCount;
  }
  return summary;
}

function optionalSeasonEpisode(value: Record<string, unknown>): {
  episode_number?: number;
  air_date?: string | null;
  name?: string;
} {
  const episode: {
    episode_number?: number;
    air_date?: string | null;
    name?: string;
  } = {};
  const episodeNumber = optionalNumberValue(value["episode_number"]);
  if (episodeNumber !== undefined) {
    episode.episode_number = episodeNumber;
  }
  episode.air_date = typeof value["air_date"] === "string" ? value["air_date"] : null;
  if (typeof value["name"] === "string") {
    episode.name = value["name"];
  }
  return episode;
}

const DEFAULT_PLACEHOLDER_NAME_RE = /^(?:第\s*\d+\s*集|Episode\s*\d+)$/i;
const CONCLUDED_SEASON_STALE_DAYS = 90;

function totalEpisodesForSeason(
  details: TmdbTvDetails,
  seasonDetails: TmdbSeasonDetails,
  seasonNumber: number,
  now: Date,
): { totalEpisodes: number; trimmed: boolean } {
  const seasonEpisodeCount = details.seasons?.find((season) => season.season_number === seasonNumber)?.episode_count;
  const rawTotal = seasonEpisodeCount ?? seasonDetails.episodes?.length ?? details.number_of_episodes;
  const episodes = seasonDetails.episodes ?? [];
  if (episodes.length === 0) {
    return { totalEpisodes: rawTotal, trimmed: false };
  }

  const utcToday = now.toISOString().slice(0, 10);
  const datedAired = episodes.filter(
    (ep) =>
      typeof ep.air_date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(ep.air_date) &&
      ep.air_date <= utcToday &&
      ep.episode_number !== undefined &&
      ep.episode_number > 0,
  );
  if (datedAired.length === 0) {
    return { totalEpisodes: rawTotal, trimmed: false };
  }

  const lastDatedEpNumber = Math.max(...datedAired.map((ep) => ep.episode_number!));
  const trailing = episodes.filter((ep) => (ep.episode_number ?? 0) > lastDatedEpNumber);
  if (trailing.length === 0 || lastDatedEpNumber >= rawTotal) {
    return { totalEpisodes: rawTotal, trimmed: false };
  }

  // Only trim when EVERY trailing episode has no air_date (no scheduled future airings).
  const allTrailingUndated = trailing.every((ep) => !ep.air_date);
  if (!allTrailingUndated) {
    return { totalEpisodes: rawTotal, trimmed: false };
  }

  const isEndedShow = details.status === "Ended" || details.status === "Canceled";
  const laterSeasonAired = (details.last_episode_to_air?.season_number ?? 0) > seasonNumber;
  const latestAirDateStr = datedAired.reduce((max, ep) => (ep.air_date! > max ? ep.air_date! : max), "");
  const daysSinceLastAired = latestAirDateStr
    ? (now.getTime() - Date.parse(`${latestAirDateStr}T00:00:00Z`)) / (24 * 60 * 60 * 1000)
    : 0;
  const noNextInThisSeason = details.next_episode_to_air?.season_number !== seasonNumber;
  const seasonConcluded =
    isEndedShow ||
    laterSeasonAired ||
    (daysSinceLastAired >= CONCLUDED_SEASON_STALE_DAYS && noNextInThisSeason);

  if (!seasonConcluded) {
    return { totalEpisodes: rawTotal, trimmed: false };
  }

  // For Ended/Canceled shows, any trailing undated episode is stale padding (e.g. 秦时明月 S6E26).
  // For Returning Series concluded seasons, require:
  //   (a) trailing names are default placeholders (`第 N 集` / `Episode N`), AND
  //   (b) dated aired episodes actually carry real non-placeholder titles (distinguishing variety
  //       placeholder padding from scripted shows where every episode is generically named `Episode N`).
  const hasRealDatedTitles = datedAired.some(
    (ep) => Boolean(ep.name?.trim()) && !DEFAULT_PLACEHOLDER_NAME_RE.test(ep.name!.trim()),
  );
  const trailingEligible =
    isEndedShow ||
    (hasRealDatedTitles &&
      trailing.every((ep) => DEFAULT_PLACEHOLDER_NAME_RE.test((ep.name ?? "").trim())));
  if (!trailingEligible) {
    return { totalEpisodes: rawTotal, trimmed: false };
  }

  return { totalEpisodes: lastDatedEpNumber, trimmed: true };
}

function latestAiredEpisodeForSeason(
  details: TmdbTvDetails,
  seasonDetails: TmdbSeasonDetails,
  seasonNumber: number,
  now: Date,
): number {
  const lastEpisode = details.last_episode_to_air;
  const summaryLatest =
    lastEpisode?.season_number === seasonNumber && lastEpisode.episode_number !== undefined
      ? lastEpisode.episode_number
      : 0;
  const utcToday = now.toISOString().slice(0, 10);
  // The patrol normally runs at 06:00 China time (22:00 UTC the previous day),
  // so a UTC date keeps an episode dated today in Asia from being counted too early,
  // while still catching episodes whose air_date has already arrived in UTC even when
  // TMDB's summary `last_episode_to_air` (or a caching proxy) lags behind.
  const airedByDate = Math.max(
    0,
    ...(seasonDetails.episodes ?? [])
      .filter(
        (episode) =>
          typeof episode.air_date === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(episode.air_date) &&
          episode.air_date <= utcToday,
      )
      .map((episode) => episode.episode_number ?? 0),
  );
  return Math.max(summaryLatest, airedByDate);
}

function normalizeTitle(value: string): string {
  return value.trim();
}

function aliasList(title: string, originalTitle: string, localizedAliases?: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalizedTitle = normalizeTitle(title);
  if (normalizedTitle) {
    seen.add(normalizedTitle.toLowerCase());
  }
  const out: string[] = [];
  const add = (candidate: string | undefined) => {
    const normalized = candidate ? normalizeTitle(candidate) : "";
    if (!normalized) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(normalized);
  };
  add(originalTitle);
  for (const alias of localizedAliases ?? []) {
    add(alias);
  }
  return out;
}

function yearFromDate(value: string): number {
  const match = /^(\d{4})/.exec(value);
  return match ? Number(match[1]) : 0;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optionalNumberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const SAFE_TMDB_ENRICHMENT_IMAGE_RE = /^\/[A-Za-z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i;

function sanitizeTmdbImagePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return SAFE_TMDB_ENRICHMENT_IMAGE_RE.test(normalized) ? normalized : null;
}

function sanitizeVoteAverage(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 10) {
    return undefined;
  }
  return Math.round(value * 10) / 10;
}

function sanitizeRuntimeMinutes(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const mins = Math.round(value);
  return mins > 0 && mins <= 1440 ? mins : undefined;
}

function uniqueNonEmptyNames(items: unknown, maxCount: number): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const name = typeof item["name"] === "string" ? item["name"].trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= maxCount) break;
  }
  return out;
}

function parseEnrichedPeople(raw: Record<string, unknown>, kind: "movie" | "tv"): TmdbEnrichedPerson[] {
  const people: TmdbEnrichedPerson[] = [];
  const seen = new Set<string>();
  const push = (person: TmdbEnrichedPerson) => {
    if (!Number.isInteger(person.id) || person.id <= 0 || !person.name) return;
    const key = `${person.type}:${person.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    people.push(person);
  };

  const credits = isRecord(raw["credits"]) ? raw["credits"] : {};
  const crew = Array.isArray(credits["crew"]) ? credits["crew"].filter(isRecord) : [];

  // 1. Directors (and TV creators)
  let directorsCount = 0;
  if (kind === "tv" && Array.isArray(raw["created_by"])) {
    for (const creator of raw["created_by"]) {
      if (!isRecord(creator) || directorsCount >= 4) continue;
      const id = Math.trunc(numberValue(creator["id"]));
      const name = stringValue(creator["name"]).trim();
      if (id > 0 && name) {
        push({
          id,
          name,
          role: "主创",
          type: "Director",
          profilePath: sanitizeTmdbImagePath(creator["profile_path"]),
        });
        directorsCount += 1;
      }
    }
  }
  for (const member of crew) {
    if (directorsCount >= 4) break;
    const job = stringValue(member["job"]).trim();
    if (job !== "Director" && job !== "Series Director") continue;
    const id = Math.trunc(numberValue(member["id"]));
    const name = stringValue(member["name"]).trim();
    if (id > 0 && name) {
      push({
        id,
        name,
        role: "导演",
        type: "Director",
        profilePath: sanitizeTmdbImagePath(member["profile_path"]),
      });
      directorsCount += 1;
    }
  }

  // 2. Writers
  let writersCount = 0;
  for (const member of crew) {
    if (writersCount >= 3) break;
    const job = stringValue(member["job"]).trim();
    if (job !== "Screenplay" && job !== "Writer" && job !== "Story") continue;
    const id = Math.trunc(numberValue(member["id"]));
    const name = stringValue(member["name"]).trim();
    if (id > 0 && name) {
      push({
        id,
        name,
        role: "编剧",
        type: "Writer",
        profilePath: sanitizeTmdbImagePath(member["profile_path"]),
      });
      writersCount += 1;
    }
  }

  // 3. Top billed cast (max 12)
  const cast = Array.isArray(credits["cast"]) ? credits["cast"].filter(isRecord) : [];
  const sortedCast = [...cast].sort(
    (a, b) =>
      (optionalNumberValue(a["order"]) ?? Number.MAX_SAFE_INTEGER) -
      (optionalNumberValue(b["order"]) ?? Number.MAX_SAFE_INTEGER),
  );
  let actorsCount = 0;
  for (const member of sortedCast) {
    if (actorsCount >= 12) break;
    const id = Math.trunc(numberValue(member["id"]));
    const name = stringValue(member["name"]).trim();
    if (id > 0 && name) {
      push({
        id,
        name,
        role: stringValue(member["character"]).trim(),
        type: "Actor",
        profilePath: sanitizeTmdbImagePath(member["profile_path"]),
      });
      actorsCount += 1;
    }
  }

  return people;
}

function parseTitleEnrichment(value: unknown, kind: "movie" | "tv"): TmdbTitleEnrichment {
  if (!isRecord(value)) {
    throw new Error(`Invalid TMDB ${kind} enrichment response`);
  }
  const overview = stringValue(value["overview"]).trim() || undefined;
  const tagline = stringValue(value["tagline"]).trim() || undefined;
  const voteAverage = sanitizeVoteAverage(value["vote_average"]);
  const status = stringValue(value["status"]).trim() || undefined;
  const releaseDate =
    (kind === "movie" ? stringValue(value["release_date"]) : stringValue(value["first_air_date"])).trim() ||
    undefined;

  let runtimeMinutes: number | undefined;
  if (kind === "movie") {
    runtimeMinutes = sanitizeRuntimeMinutes(value["runtime"]);
  } else {
    if (Array.isArray(value["episode_run_time"])) {
      for (const r of value["episode_run_time"]) {
        const parsed = sanitizeRuntimeMinutes(r);
        if (parsed !== undefined) {
          runtimeMinutes = parsed;
          break;
        }
      }
    }
    if (runtimeMinutes === undefined && isRecord(value["last_episode_to_air"])) {
      runtimeMinutes = sanitizeRuntimeMinutes(value["last_episode_to_air"]["runtime"]);
    }
  }

  const genres = uniqueNonEmptyNames(value["genres"], 8);
  const networks = kind === "tv" ? uniqueNonEmptyNames(value["networks"], 5) : [];
  const studios =
    networks.length > 0 ? networks : uniqueNonEmptyNames(value["production_companies"], 5);
  const people = parseEnrichedPeople(value, kind);

  return {
    ...(overview !== undefined ? { overview } : {}),
    ...(tagline !== undefined ? { tagline } : {}),
    ...(voteAverage !== undefined ? { voteAverage } : {}),
    ...(runtimeMinutes !== undefined ? { runtimeMinutes } : {}),
    ...(releaseDate !== undefined ? { releaseDate } : {}),
    ...(status !== undefined ? { status } : {}),
    genres,
    studios,
    people,
  };
}

function parseSeasonEnrichment(value: unknown, fallbackSeasonNumber: number): TmdbSeasonEnrichment {
  if (!isRecord(value)) {
    throw new Error("Invalid TMDB season enrichment response");
  }
  const seasonNumber = optionalNumberValue(value["season_number"]) ?? fallbackSeasonNumber;
  const name = stringValue(value["name"]).trim();
  const overview = stringValue(value["overview"]).trim();
  const airDate = typeof value["air_date"] === "string" && value["air_date"].trim() ? value["air_date"].trim() : null;
  const posterPath = sanitizeTmdbImagePath(value["poster_path"]);

  const rawEpisodes = Array.isArray(value["episodes"]) ? value["episodes"].filter(isRecord) : [];
  const episodes: TmdbEpisodeEnrichment[] = [];
  for (const ep of rawEpisodes) {
    const epNum = Math.trunc(numberValue(ep["episode_number"]));
    if (epNum <= 0) continue;
    episodes.push({
      episodeNumber: epNum,
      name: stringValue(ep["name"]).trim(),
      overview: stringValue(ep["overview"]).trim(),
      airDate: typeof ep["air_date"] === "string" && ep["air_date"].trim() ? ep["air_date"].trim() : null,
      runtimeMinutes: sanitizeRuntimeMinutes(ep["runtime"]) ?? null,
      stillPath: sanitizeTmdbImagePath(ep["still_path"]),
      voteAverage: sanitizeVoteAverage(ep["vote_average"]) ?? null,
    });
  }
  episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);

  return {
    seasonNumber,
    name,
    overview,
    airDate,
    posterPath,
    episodes,
  };
}
