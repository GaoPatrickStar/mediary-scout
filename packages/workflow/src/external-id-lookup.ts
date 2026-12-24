/**
 * Deterministic external media ID / URL parsing and lightweight metadata resolution.
 *
 * Prevents explicit identifiers (`tmdb:1399`, `tt0944947`, `tvdb:121361`,
 * `douban:1292052`, `bangumi:1234`, or their full URLs) from falling into fuzzy
 * keyword search or LLM plot-description guessing.
 */

export type ExternalIdSource = "tmdb" | "imdb" | "tvdb" | "douban" | "bangumi";

export interface ExternalIdQuery {
  source: ExternalIdSource;
  /** Canonical string ID (numeric string for tmdb/tvdb/douban/bangumi; `tt...` for imdb). */
  id: string;
  /** Optional media-type hint extracted from URL or explicit prefix (e.g. `tmdb/tv/1399`). */
  mediaHint?: "movie" | "tv";
}

export interface ExternalSubjectHint {
  source: "douban" | "bangumi";
  id: string;
  title: string;
  originalTitle?: string;
  aliases?: string[];
  year?: number;
  mediaHint?: "movie" | "tv";
  imdbId?: string;
}

export type ExternalTextFetch = (
  url: string,
  init: { method: "GET"; headers: Record<string, string>; timeoutMs: number },
) => Promise<{ ok: boolean; status: number; text: string }>;

const DEFAULT_EXTERNAL_TIMEOUT_MS = 6_000;
const GENERIC_USER_AGENT = "mediary-scout/1.0 (+https://github.com/fancydirty/mediary-scout)";
const DOUBAN_MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const TMDB_URL_RE =
  /^https?:\/\/(?:www\.)?themoviedb\.org\/(movie|tv)\/(\d+)(?:[/?#-].*)?$/i;
const IMDB_URL_RE =
  /^https?:\/\/(?:(?:www|m)\.)?imdb\.com\/title\/(tt\d{6,10})(?:[/?#].*)?$/i;
const TVDB_URL_RE =
  /^https?:\/\/(?:www\.)?thetvdb\.com\/(?:dereferrer\/)?(series|movies)\/(\d+)(?:[/?#].*)?$/i;
const DOUBAN_URL_RE =
  /^https?:\/\/(?:movie|m)\.douban\.com\/(?:movie\/)?subject\/(\d+)(?:[/?#].*)?$/i;
const BANGUMI_URL_RE =
  /^https?:\/\/(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/(\d+)(?:[/?#].*)?$/i;

const TMDB_TYPED_PREFIX_RE =
  /^(?:tmdb|tmdbid)[\s:/=-]+(movie|tv)[\s:/=-]+(\d+)$/i;
const TMDB_PREFIX_RE =
  /^(?:tmdb|tmdbid)[\s:=#-]+(\d+)$/i;
const IMDB_BARE_OR_PREFIX_RE =
  /^(?:(?:imdb|imdbid)[\s:=#-]+)?(tt\d{6,10})$/i;
const TVDB_PREFIX_RE =
  /^(?:thetvdb|tvdb|tvdbid)[\s:=#-]+(\d+)$/i;
const DOUBAN_PREFIX_RE =
  /^(?:douban|doubanid|db)[\s:=#-]+(\d+)$/i;
const BANGUMI_PREFIX_RE =
  /^(?:bangumi|bangumiid|bgm|bgmid)[\s:=#-]+(\d+)$/i;

function unwrapBrackets(value: string): string {
  let out = value.trim();
  while (
    (out.startsWith("{") && out.endsWith("}")) ||
    (out.startsWith("[") && out.endsWith("]")) ||
    (out.startsWith("(") && out.endsWith(")"))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function validPositiveNumericId(raw: string): string | null {
  if (!/^\d{1,12}$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return String(parsed);
}

/**
 * Parse an explicit external ID or media URL from a user search query.
 *
 * Deliberately ignores bare numbers (e.g. "2012", "1917", "300") so movie titles
 * made of digits continue to search TMDB normally.
 */
export function parseExternalIdQuery(query: string): ExternalIdQuery | null {
  const trimmed = query.trim();
  if (!trimmed) return null;

  // 1. URLs first (most specific)
  const tmdbUrl = TMDB_URL_RE.exec(trimmed);
  if (tmdbUrl?.[1] && tmdbUrl[2]) {
    const id = validPositiveNumericId(tmdbUrl[2]);
    if (id) {
      return {
        source: "tmdb",
        id,
        mediaHint: tmdbUrl[1].toLowerCase() === "movie" ? "movie" : "tv",
      };
    }
  }
  const imdbUrl = IMDB_URL_RE.exec(trimmed);
  if (imdbUrl?.[1]) {
    return { source: "imdb", id: imdbUrl[1].toLowerCase() };
  }
  const tvdbUrl = TVDB_URL_RE.exec(trimmed);
  if (tvdbUrl?.[1] && tvdbUrl[2]) {
    const id = validPositiveNumericId(tvdbUrl[2]);
    if (id) {
      return {
        source: "tvdb",
        id,
        mediaHint: tvdbUrl[1].toLowerCase() === "movies" ? "movie" : "tv",
      };
    }
  }
  const doubanUrl = DOUBAN_URL_RE.exec(trimmed);
  if (doubanUrl?.[1]) {
    const id = validPositiveNumericId(doubanUrl[1]);
    if (id) return { source: "douban", id };
  }
  const bangumiUrl = BANGUMI_URL_RE.exec(trimmed);
  if (bangumiUrl?.[1]) {
    const id = validPositiveNumericId(bangumiUrl[1]);
    if (id) return { source: "bangumi", id };
  }

  // 2. Explicit prefixed IDs (optionally wrapped in {}, [], or ())
  const unwrapped = unwrapBrackets(trimmed);
  if (!unwrapped) return null;

  const tmdbTyped = TMDB_TYPED_PREFIX_RE.exec(unwrapped);
  if (tmdbTyped?.[1] && tmdbTyped[2]) {
    const id = validPositiveNumericId(tmdbTyped[2]);
    if (id) {
      return {
        source: "tmdb",
        id,
        mediaHint: tmdbTyped[1].toLowerCase() === "movie" ? "movie" : "tv",
      };
    }
  }

  const tmdbPrefix = TMDB_PREFIX_RE.exec(unwrapped);
  if (tmdbPrefix?.[1]) {
    const id = validPositiveNumericId(tmdbPrefix[1]);
    if (id) return { source: "tmdb", id };
  }

  const imdbMatch = IMDB_BARE_OR_PREFIX_RE.exec(unwrapped);
  if (imdbMatch?.[1]) {
    return { source: "imdb", id: imdbMatch[1].toLowerCase() };
  }

  const tvdbPrefix = TVDB_PREFIX_RE.exec(unwrapped);
  if (tvdbPrefix?.[1]) {
    const id = validPositiveNumericId(tvdbPrefix[1]);
    if (id) return { source: "tvdb", id };
  }

  const doubanPrefix = DOUBAN_PREFIX_RE.exec(unwrapped);
  if (doubanPrefix?.[1]) {
    const id = validPositiveNumericId(doubanPrefix[1]);
    if (id) return { source: "douban", id };
  }

  const bangumiPrefix = BANGUMI_PREFIX_RE.exec(unwrapped);
  if (bangumiPrefix?.[1]) {
    const id = validPositiveNumericId(bangumiPrefix[1]);
    if (id) return { source: "bangumi", id };
  }

  return null;
}

export interface PathExternalIds {
  tmdbId?: number;
  imdbId?: string;
  tvdbId?: string;
  doubanId?: string;
  bangumiId?: string;
}

const PATH_TMDB_RE = /(?:\{|\[|\(|(?:^|[^a-z0-9]))(?:tmdbid|tmdb)[\s:=#-]+(\d{1,12})(?:\}|\]|\)|(?=$|[^0-9]))/i;
const PATH_IMDB_RE = /(?:\{|\[|\(|(?:^|[^a-z0-9]))(?:(?:imdb|imdbid)[\s:=#-]+)?(tt\d{6,10})(?:\}|\]|\)|(?=$|[^0-9]))/i;
const PATH_TVDB_RE = /(?:\{|\[|\(|(?:^|[^a-z0-9]))(?:thetvdb|tvdbid|tvdb)[\s:=#-]+(\d{1,12})(?:\}|\]|\)|(?=$|[^0-9]))/i;
const PATH_DOUBAN_RE = /(?:\{|\[|\(|(?:^|[^a-z0-9]))(?:doubanid|douban)[\s:=#-]+(\d{2,12})(?:\}|\]|\)|(?=$|[^0-9]))/i;
const PATH_BANGUMI_RE = /(?:\{|\[|\(|(?:^|[^a-z0-9]))(?:bangumiid|bangumi|bgmid|bgm)[\s:=#-]+(\d{2,12})(?:\}|\]|\)|(?=$|[^0-9]))/i;

/**
 * Extract external ID hints embedded in a directory/file path or folder name
 * (e.g. `Show (2024) {tmdb-1399}`, `Show [tmdbid=1399]`, `Movie [tt0133093]`).
 */
export function extractExternalIdsFromPath(pathOrName: string): PathExternalIds {
  const out: PathExternalIds = {};
  const tmdb = PATH_TMDB_RE.exec(pathOrName);
  if (tmdb?.[1]) {
    const n = Number(tmdb[1]);
    if (Number.isSafeInteger(n) && n > 0) out.tmdbId = n;
  }
  const imdb = PATH_IMDB_RE.exec(pathOrName);
  if (imdb?.[1]) out.imdbId = imdb[1].toLowerCase();
  const tvdb = PATH_TVDB_RE.exec(pathOrName);
  if (tvdb?.[1]) {
    const id = validPositiveNumericId(tvdb[1]);
    if (id) out.tvdbId = id;
  }
  const douban = PATH_DOUBAN_RE.exec(pathOrName);
  if (douban?.[1]) {
    const id = validPositiveNumericId(douban[1]);
    if (id) out.doubanId = id;
  }
  const bangumi = PATH_BANGUMI_RE.exec(pathOrName);
  if (bangumi?.[1]) {
    const id = validPositiveNumericId(bangumi[1]);
    if (id) out.bangumiId = id;
  }
  return out;
}

async function defaultExternalTextFetch(
  url: string,
  init: { method: "GET"; headers: Record<string, string>; timeoutMs: number },
): Promise<{ ok: boolean; status: number; text: string }> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  const text = await response.text();
  return { ok: response.ok, status: response.status, text };
}

function yearFromString(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1880 && raw <= 2100) {
    return raw;
  }
  if (typeof raw !== "string") return undefined;
  const m = /\b(19\d{2}|20\d{2})\b/.exec(raw);
  return m?.[1] ? Number(m[1]) : undefined;
}

function extractImdbIdFromText(text: string): string | undefined {
  const m = /\b(tt\d{6,10})\b/i.exec(text);
  return m?.[1] ? m[1].toLowerCase() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Resolve a Bangumi subject ID via public `api.bgm.tv/v0/subjects/{id}` into a lightweight
 * title/year/IMDb hint so TMDB can locate the canonical entry.
 */
export async function resolveBangumiSubjectHint(
  bangumiId: string,
  opts: {
    fetchText?: ExternalTextFetch;
    accessToken?: string;
    timeoutMs?: number;
  } = {},
): Promise<ExternalSubjectHint | null> {
  const id = validPositiveNumericId(bangumiId);
  if (!id) return null;
  const fetchText = opts.fetchText ?? defaultExternalTextFetch;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": GENERIC_USER_AGENT,
  };
  if (opts.accessToken?.trim()) {
    headers.Authorization = `Bearer ${opts.accessToken.trim()}`;
  }

  let res: { ok: boolean; status: number; text: string };
  try {
    res = await fetchText(`https://api.bgm.tv/v0/subjects/${encodeURIComponent(id)}`, {
      method: "GET",
      headers,
      timeoutMs: opts.timeoutMs ?? DEFAULT_EXTERNAL_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;

  let data: unknown;
  try {
    data = JSON.parse(res.text);
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;

  const nameCn = typeof data["name_cn"] === "string" ? data["name_cn"].trim() : "";
  const name = typeof data["name"] === "string" ? data["name"].trim() : "";
  const title = nameCn || name;
  if (!title) return null;

  const aliases: string[] = [];
  let imdbId: string | undefined;
  const infobox = Array.isArray(data["infobox"]) ? data["infobox"] : [];
  for (const item of infobox) {
    if (!isRecord(item)) continue;
    const key = typeof item["key"] === "string" ? item["key"].trim().toLowerCase() : "";
    const val = item["value"];
    const values: string[] = [];
    if (typeof val === "string") {
      values.push(val);
    } else if (Array.isArray(val)) {
      for (const entry of val) {
        if (isRecord(entry) && typeof entry["v"] === "string") {
          values.push(entry["v"]);
        }
      }
    }
    if (key.includes("imdb") && !imdbId) {
      for (const v of values) {
        const hit = extractImdbIdFromText(v);
        if (hit) {
          imdbId = hit;
          break;
        }
      }
    }
    if (key === "别名" || key === "中文名" || key === "英文名") {
      for (const v of values) {
        const clean = v.trim();
        if (clean && clean !== title && clean !== name && !aliases.includes(clean)) {
          aliases.push(clean);
        }
      }
    }
  }

  const platform = typeof data["platform"] === "string" ? data["platform"].trim() : "";
  const subjectType = typeof data["type"] === "number" ? data["type"] : 0;
  let mediaHint: "movie" | "tv" | undefined;
  if (platform === "剧场版" || platform === "电影" || platform.toLowerCase() === "movie") {
    mediaHint = "movie";
  } else if (subjectType === 2 || subjectType === 6 || platform === "TV" || platform === "WEB") {
    mediaHint = "tv";
  }

  const year = yearFromString(data["date"]);
  return {
    source: "bangumi",
    id,
    title,
    ...(name && name !== title ? { originalTitle: name } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(mediaHint !== undefined ? { mediaHint } : {}),
    ...(imdbId !== undefined ? { imdbId } : {}),
  };
}

/**
 * Resolve a Douban subject ID into a lightweight title/year/IMDb hint so TMDB can
 * locate the canonical entry. Tries Douban's mobile JSON endpoint first, and falls back
 * to the public subject page HTML (which exposes the exact `IMDb: tt...` identifier).
 */
export async function resolveDoubanSubjectHint(
  doubanId: string,
  opts: {
    fetchText?: ExternalTextFetch;
    timeoutMs?: number;
  } = {},
): Promise<ExternalSubjectHint | null> {
  const id = validPositiveNumericId(doubanId);
  if (!id) return null;
  const fetchText = opts.fetchText ?? defaultExternalTextFetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EXTERNAL_TIMEOUT_MS;

  let rexxarHint: ExternalSubjectHint | null = null;
  try {
    const res = await fetchText(
      `https://m.douban.com/rexxar/api/v2/subject/${encodeURIComponent(id)}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Referer: `https://m.douban.com/movie/subject/${encodeURIComponent(id)}/`,
          "User-Agent": DOUBAN_MOBILE_UA,
        },
        timeoutMs,
      },
    );
    if (res.ok) {
      const parsed: unknown = JSON.parse(res.text);
      if (isRecord(parsed)) {
        const title = typeof parsed["title"] === "string" ? parsed["title"].trim() : "";
        const originalTitle =
          typeof parsed["original_title"] === "string" ? parsed["original_title"].trim() : "";
        const primary = title || originalTitle;
        if (primary) {
          const isTv =
            parsed["is_tv"] === true ||
            (typeof parsed["type"] === "string" && parsed["type"].trim().toLowerCase() === "tv");
          const pubdates = Array.isArray(parsed["pubdate"])
            ? parsed["pubdate"].filter((v): v is string => typeof v === "string")
            : [];
          const year = yearFromString(parsed["year"]) ?? yearFromString(pubdates[0]);
          const aliases = Array.isArray(parsed["aka"])
            ? parsed["aka"]
                .filter((v): v is string => typeof v === "string")
                .map((v) => v.trim())
                .filter((v) => v.length > 0 && v !== primary && v !== originalTitle)
            : [];
          const imdbFromPayload = extractImdbIdFromText(
            typeof parsed["imdb"] === "string" ? parsed["imdb"] : "",
          );
          rexxarHint = {
            source: "douban",
            id,
            title: primary,
            ...(originalTitle && originalTitle !== primary ? { originalTitle } : {}),
            ...(aliases.length > 0 ? { aliases } : {}),
            ...(year !== undefined ? { year } : {}),
            mediaHint: isTv ? "tv" : "movie",
            ...(imdbFromPayload ? { imdbId: imdbFromPayload } : {}),
          };
        }
      }
    }
  } catch {
    // Fall through to HTML fallback.
  }

  if (rexxarHint) {
    return rexxarHint;
  }

  // Fallback: public Douban subject HTML (contains IMDb ID + title + year)
  try {
    const res = await fetchText(`https://movie.douban.com/subject/${encodeURIComponent(id)}/`, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": GENERIC_USER_AGENT,
      },
      timeoutMs,
    });
    if (!res.ok || !res.text) return null;
    const imdbId = extractImdbIdFromText(res.text);
    const titleMatch = /<title>\s*([^<]+?)\s*(?:\(豆瓣\))?\s*<\/title>/i.exec(res.text);
    const title = titleMatch?.[1]?.replace(/\s*\(豆瓣\)\s*$/, "").trim() ?? "";
    const yearMatch = /<span class="year">\((\d{4})\)<\/span>/i.exec(res.text);
    const year = yearMatch?.[1] ? Number(yearMatch[1]) : undefined;
    const isTv = /集数:|单集片长:|season/i.test(res.text);
    if (!title && !imdbId) return null;
    return {
      source: "douban",
      id,
      title: title || imdbId || id,
      ...(year !== undefined ? { year } : {}),
      mediaHint: isTv ? "tv" : "movie",
      ...(imdbId ? { imdbId } : {}),
    };
  } catch {
    return null;
  }
}
