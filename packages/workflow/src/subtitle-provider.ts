/**
 * assrt.net(伪射手)字幕 API 客户端。免费官方 API,零反爬。两段式:
 *   search(keyword) → sub/search → 候选降维成 {id, title, lang}(agent 只看这些)
 *   detail(id)      → sub/detail → 该字幕包的 filelist(文件名 + 单集直链)
 *
 * 速率限制与容错:
 *   assrt.net 连续请求会触发限流(status=30900 / HTTP 429 / sub=null / result=null)。
 *   生产环境按 token 共享串行节流队列(默认最小间隔 10.5s),命中限流时自动退避重试一次;
 *   对外仍坚持软容错哲学(对齐 PanSou):任何非命中一律返回空,绝不抛错,同时通过
 *   searchWithMeta / detailWithMeta 向上层区分「真无结果」与「触发限流」。
 */
const ASSRT_BASE_URL = "https://api.assrt.net/v1";
const ASSRT_FETCH_TIMEOUT_MS = 15000;

/** Default end-to-start spacing between consecutive real assrt API requests per token. */
export const DEFAULT_ASSRT_MIN_INTERVAL_MS = 10_500;
/** Default retry backoff delays when an assrt request still hits rate limiting. */
export const DEFAULT_ASSRT_RATE_LIMIT_RETRY_DELAYS_MS: readonly number[] = [11_000];

export type AssrtFetchJson = (url: string) => Promise<unknown>;

export interface AssrtClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realtimeAssrtClock: AssrtClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class AssrtRateLimitError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "AssrtRateLimitError";
    if (statusCode !== undefined) {
      this.statusCode = statusCode;
    }
  }
}

export interface AssrtCandidate {
  id: number;
  /** native_name(中文名)· videoname(发布名),给 agent 语义判断用。 */
  title: string;
  /** 语言标签,如 "英 简 双语"。空串表示未知。 */
  lang: string;
  /** 社区评分(vote_score)。API 无排序参数,这是给 agent 的"大家选择"证据。 */
  voteScore?: number;
  /** 字幕组/来源站(release_site),质量语义判断的证据。 */
  releaseSite?: string;
  /** 上传时间(upload_time),新旧判断证据。 */
  uploadTime?: string;
}

export interface AssrtSubtitleFile {
  filename: string;
  url: string;
}

export interface AssrtSearchResult {
  candidates: AssrtCandidate[];
  rateLimited: boolean;
}

export interface AssrtDetailResult {
  files: AssrtSubtitleFile[];
  rateLimited: boolean;
}

/** The subtitle-provider surface the orchestrator/sandbox depend on (search +
 *  detail). AssrtSubtitleProvider implements it; tests inject a spy of the same
 *  shape. Named so the shape isn't hand-duplicated across call sites. */
export interface AssrtProviderPort {
  search(keyword: string): Promise<AssrtCandidate[]>;
  detail(id: number): Promise<AssrtSubtitleFile[]>;
  searchWithMeta?(keyword: string): Promise<AssrtSearchResult>;
  detailWithMeta?(id: number): Promise<AssrtDetailResult>;
}

export interface AssrtSubtitleProviderOptions {
  token: string;
  fetchJson?: AssrtFetchJson;
  /** Clock used for pacing & backoff waits (injectable for deterministic tests). */
  clock?: AssrtClock;
  /** Minimum end-to-start interval (ms) between requests for the same token.
   *  Defaults to 10_500ms for real HTTP calls, and 0 when a custom fetchJson is injected. */
  minIntervalMs?: number;
  /** Retry delays (ms) when assrt returns a rate-limit signal (30900 / 429 / result:null).
   *  Defaults to [11_000] for real HTTP calls, and [] when a custom fetchJson is injected. */
  rateLimitRetryDelaysMs?: readonly number[];
  /** Share the per-token pacing queue across provider instances in this process.
   *  Defaults to true when using default real fetchJson + clock, false in isolated tests. */
  shareTokenPacer?: boolean;
}

interface TokenPacerState {
  tail: Promise<void>;
  lastCompletedAt: number;
}

const sharedTokenPacers = new Map<string, TokenPacerState>();

/** Test hook: clear process-wide per-token pacer states. */
export function resetSharedAssrtPacers(): void {
  sharedTokenPacers.clear();
}

function getOrCreateSharedPacer(token: string): TokenPacerState {
  let state = sharedTokenPacers.get(token);
  if (!state) {
    state = { tail: Promise.resolve(), lastCompletedAt: Number.NEGATIVE_INFINITY };
    sharedTokenPacers.set(token, state);
  }
  return state;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function isRateLimitBody(body: unknown): boolean {
  if (!isRecord(body)) {
    // null / undefined / non-object response (e.g. empty body or bare null under rate limit)
    return true;
  }
  const status = body["status"];
  if (status === 30900) return true;
  if (typeof status === "number" && status !== 0) {
    // 20001 = invalid token, 20000 = missing param, etc. — do not confuse with rate limit.
    const errmsg = str(body["errmsg"]);
    return /limit|frequent|too many|rate/i.test(errmsg);
  }
  if (status === undefined) {
    // e.g. `{ result: null }` without status
    return body["result"] === null || body["sub"] === null;
  }
  if (status === 0) {
    const sub = body["sub"];
    if (sub === null || sub === undefined) return true;
    if (isRecord(sub)) {
      if (sub["result"] === null) return true;
      if (sub["subs"] === null) return true;
    }
  }
  return false;
}

function parseSearchCandidates(body: unknown): AssrtCandidate[] {
  if (!isRecord(body) || body["status"] !== 0) return [];
  const sub = body["sub"];
  if (!isRecord(sub)) return [];
  const subs = sub["subs"];
  // No-result sends an empty OBJECT {}, a hit sends an ARRAY — so guard on Array.
  if (!Array.isArray(subs)) return [];
  const out: AssrtCandidate[] = [];
  for (const entry of subs) {
    if (!isRecord(entry)) continue;
    const id = entry["id"];
    if (typeof id !== "number") continue;
    const nativeName = str(entry["native_name"]).trim();
    const videoName = str(entry["videoname"]).trim();
    const title = [nativeName, videoName].filter(Boolean).join(" · ") || `assrt #${id}`;
    const lang = isRecord(entry["lang"]) ? str(entry["lang"]["desc"]).trim() : "";
    // Community-pick evidence: the API can't sort by votes/downloads, so we
    // surface what search already returns (vote_score/release_site/upload_time)
    // and let the agent weigh it semantically. Keys omitted when absent.
    const voteScoreRaw = entry["vote_score"];
    const voteScore = typeof voteScoreRaw === "number" ? voteScoreRaw : undefined;
    const releaseSite = str(entry["release_site"]).trim();
    const uploadTime = str(entry["upload_time"]).trim();
    out.push({
      id,
      title,
      lang,
      ...(voteScore === undefined ? {} : { voteScore }),
      ...(releaseSite ? { releaseSite } : {}),
      ...(uploadTime ? { uploadTime } : {}),
    });
  }
  return out;
}

function parseDetailFiles(body: unknown): AssrtSubtitleFile[] {
  if (!isRecord(body) || body["status"] !== 0) return [];
  const sub = body["sub"];
  if (!isRecord(sub) || !Array.isArray(sub["subs"]) || sub["subs"].length === 0) return [];
  const record = sub["subs"][0];
  if (!isRecord(record)) return [];
  const filelist = record["filelist"];
  if (Array.isArray(filelist) && filelist.length > 0) {
    const files: AssrtSubtitleFile[] = [];
    for (const item of filelist) {
      if (!isRecord(item)) continue;
      const filename = str(item["f"]).trim();
      const fileUrl = str(item["url"]).trim();
      if (filename && fileUrl) files.push({ filename, url: fileUrl });
    }
    if (files.length > 0) return files;
  }
  // Fallback: the whole-package zip.
  const zipName = str(record["filename"]).trim();
  const zipUrl = str(record["url"]).trim();
  return zipName && zipUrl ? [{ filename: zipName, url: zipUrl }] : [];
}

export class AssrtSubtitleProvider implements AssrtProviderPort {
  private readonly token: string;
  private readonly fetchJson: AssrtFetchJson;
  private readonly clock: AssrtClock;
  private readonly minIntervalMs: number;
  private readonly rateLimitRetryDelaysMs: readonly number[];
  private readonly pacer: TokenPacerState;

  constructor(options: AssrtSubtitleProviderOptions) {
    this.token = options.token;
    const usingDefaultFetch = options.fetchJson === undefined;
    this.fetchJson = options.fetchJson ?? defaultAssrtFetchJson;
    this.clock = options.clock ?? realtimeAssrtClock;
    this.minIntervalMs = options.minIntervalMs ?? (usingDefaultFetch ? DEFAULT_ASSRT_MIN_INTERVAL_MS : 0);
    this.rateLimitRetryDelaysMs =
      options.rateLimitRetryDelaysMs ?? (usingDefaultFetch ? DEFAULT_ASSRT_RATE_LIMIT_RETRY_DELAYS_MS : []);
    const useSharedPacer = options.shareTokenPacer ?? (usingDefaultFetch && options.clock === undefined);
    this.pacer = useSharedPacer
      ? getOrCreateSharedPacer(this.token)
      : { tail: Promise.resolve(), lastCompletedAt: Number.NEGATIVE_INFINITY };
  }

  private async runPaced<T>(fn: () => Promise<T>): Promise<T> {
    if (this.minIntervalMs <= 0) {
      return fn();
    }
    const previous = this.pacer.tail;
    let release!: () => void;
    this.pacer.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (Number.isFinite(this.pacer.lastCompletedAt)) {
        const waitMs = this.minIntervalMs - (this.clock.now() - this.pacer.lastCompletedAt);
        if (waitMs > 0) {
          await this.clock.sleep(waitMs);
        }
      }
      try {
        return await fn();
      } finally {
        this.pacer.lastCompletedAt = this.clock.now();
      }
    } finally {
      release();
    }
  }

  private async fetchWithRateLimitRetry(url: string): Promise<{ body: unknown; rateLimited: boolean; failed: boolean }> {
    for (let attempt = 0; ; attempt += 1) {
      let body: unknown;
      let hitRateLimit = false;
      try {
        body = await this.runPaced(() => this.fetchJson(url));
        hitRateLimit = isRateLimitBody(body);
      } catch (err) {
        if (err instanceof AssrtRateLimitError) {
          hitRateLimit = true;
        } else {
          return { body: undefined, rateLimited: false, failed: true };
        }
      }

      if (!hitRateLimit) {
        return { body, rateLimited: false, failed: false };
      }

      const retryDelayMs = this.rateLimitRetryDelaysMs[attempt];
      if (retryDelayMs === undefined) {
        return { body, rateLimited: true, failed: false };
      }
      if (retryDelayMs > 0) {
        await this.clock.sleep(retryDelayMs);
      }
    }
  }

  /** Search assrt for a keyword, distinguishing genuine empty results from rate limiting. */
  async searchWithMeta(keyword: string): Promise<AssrtSearchResult> {
    const url = `${ASSRT_BASE_URL}/sub/search?token=${encodeURIComponent(this.token)}&q=${encodeURIComponent(keyword)}&cnt=15`;
    const res = await this.fetchWithRateLimitRetry(url);
    if (res.failed || res.rateLimited) {
      return { candidates: [], rateLimited: res.rateLimited };
    }
    return { candidates: parseSearchCandidates(res.body), rateLimited: false };
  }

  /** Search assrt for a keyword. Returns [] on ANY miss/error (never throws). */
  async search(keyword: string): Promise<AssrtCandidate[]> {
    const res = await this.searchWithMeta(keyword);
    return res.candidates;
  }

  /** Fetch one subtitle package's downloadable files, surfacing rate-limit status. */
  async detailWithMeta(id: number): Promise<AssrtDetailResult> {
    const url = `${ASSRT_BASE_URL}/sub/detail?token=${encodeURIComponent(this.token)}&id=${id}`;
    const res = await this.fetchWithRateLimitRetry(url);
    if (res.failed || res.rateLimited) {
      return { files: [], rateLimited: res.rateLimited };
    }
    return { files: parseDetailFiles(res.body), rateLimited: false };
  }

  /** Fetch one subtitle package's downloadable files. Prefers the per-episode
   *  filelist; falls back to the whole-package zip. [] on any miss/error. */
  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    const res = await this.detailWithMeta(id);
    return res.files;
  }
}

async function defaultAssrtFetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { method: "GET", signal: AbortSignal.timeout(ASSRT_FETCH_TIMEOUT_MS) });
  if (response.status === 429 || response.status === 503) {
    throw new AssrtRateLimitError(`assrt rate limited with HTTP ${response.status}`, response.status);
  }
  if (!response.ok) {
    throw new Error(`assrt request failed with HTTP ${response.status}`);
  }
  const text = await response.text();
  if (!text.trim()) {
    // Empty 200 body happens on assrt bursts; treat as rate-limit signal so retry kicks in.
    throw new AssrtRateLimitError("assrt returned empty response body", response.status);
  }
  return JSON.parse(text);
}
