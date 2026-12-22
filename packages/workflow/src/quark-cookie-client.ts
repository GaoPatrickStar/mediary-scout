/**
 * 阿里云盘族 (Alibaba cloud-drive family) HTTP client — 夸克 and UC share ONE
 * protocol. Originally quark-only; UC joined 2026-10-23 after live probing
 * proved every layer identical (share token → detail → save → poll, the same
 * `{code, message, data}` envelope, and even the same dead-cookie code 31001).
 * The two differ ONLY in host / fixed query / UA / referer — everything below
 * is driven by a `CloudDriveProfile`, never by a brand `if`.
 *
 * Cookie auth at `<baseUrl>`, JSON bodies, response shape
 * `{code, message, data}` where `code===0` is success. No signature params
 * (kps/sign/vcode) are needed — the cookie alone authenticates.
 *
 * 转存 (the 115-秒传 equivalent) is a 4-step chain: share token → share detail →
 * save → poll task. Magnet/offline has NO usable web API on quark, and on UC it
 * is gated behind a runtime-injected `window.encryption` (see the brand
 * evaluation ledger), so it lives in the executor's fail-loud path, not here.
 */

import { parseFiniteMetric } from "./domain.js";
import { fetchWithTimeout } from "./fetch-with-timeout.js";
import { DriveFileNotFoundError, type DriveDownloadLink } from "./ports.js";
import { assertSafeExternalHttpUrl } from "./safe-external-url.js";

/** The per-brand half of the family protocol: everything that actually differs. */
export interface CloudDriveProfile {
  /** Brand key — also the StorageProvider id. */
  key: "quark" | "uc";
  /** Human label used in error messages. */
  label: string;
  baseUrl: string;
  /** Fixed query string every pc-web call carries for this brand. The two are
   *  NOT interchangeable: sending quark's `pr=ucpro&fr=pc&uc_param_str=` to UC
   *  returns 403 code=41027 分享不存在 (verified live 2026-10-23). */
  query: string;
  userAgent: string;
  /** Desktop client UA required by `/1/clouddrive/file/download` (Quark rejects
   *  plain Chrome/124 UA with code=23018 — live-verified 2026-11-28).
   *  Optional for custom profiles; defaults to `userAgent`. */
  downloadUserAgent?: string;
  referer: string;
  origin: string;
  /** Uppercase prefix for thrown error codes (QUARK_… / UC_…). */
  errorPrefix: string;
  /** Stable browser-site host a user pastes a share link from (docs/UI only). */
  shareHostPattern: RegExp;
}

/**
 * Anchor a share-host pattern so it can only match at a real host boundary.
 * Without this, an unanchored `pan\.quark\.cn\/s\/…` accepts BOTH
 * `https://evilpan.quark.cn/s/x` (a lookalike registrable domain) and
 * `https://attacker.com/drive.uc.cn/s/x` (a path substring) — either would become
 * a "transferable" candidate that can never land. Leading whitespace is tolerated
 * (pasted links often carry it); anything else must be the URL's very start.
 */
function SHARE_HOST(body: RegExp): RegExp {
  return new RegExp(`^\\s*(?:https?:\\/\\/)?${body.source}`, body.flags);
}

export const QUARK_PROFILE: CloudDriveProfile = {
  key: "quark",
  label: "夸克网盘",
  baseUrl: "https://drive-pc.quark.cn",
  // uc_param_str is intentionally empty.
  query: "pr=ucpro&fr=pc&uc_param_str=",
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124 Safari/537.36",
  downloadUserAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 " +
    "Safari/537.36 Channel/pckk_other_ch",
  referer: "https://pan.quark.cn/",
  origin: "https://pan.quark.cn",
  errorPrefix: "QUARK",
  shareHostPattern: SHARE_HOST(/pan\.quark\.cn\/s\/([0-9a-zA-Z]+)(?:[?#]([^#]*))?/),
};

/** UC profile — captured live 2026-10-23 (drive.uc.cn web client 2.5.20). */
export const UC_PROFILE: CloudDriveProfile = {
  key: "uc",
  label: "UC网盘",
  baseUrl: "https://pc-api.uc.cn",
  query: "pr=UCBrowser&fr=pc&sys=darwin&ve=1.8.6",
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "uc-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 " +
    "Safari/537.36 Channel/pckk_other_ch",
  downloadUserAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "uc-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 " +
    "Safari/537.36 Channel/pckk_other_ch",
  referer: "https://drive.uc.cn",
  origin: "https://drive.uc.cn",
  errorPrefix: "UC",
  shareHostPattern: SHARE_HOST(/drive\.uc\.cn\/s\/([0-9a-zA-Z]+)(?:[?#]([^#]*))?/),
};

/** `file/sort` page size. Quark's own web client uses 50 — a directory with more
 *  entries MUST be stitched across pages (see `listItems`). */
const DEFAULT_LIST_PAGE_SIZE = 50;
/** Stitch pages up to this many entries, then fail loud (`QUARK_LIST_TOO_LARGE`).
 *  A 204-episode season pack is 5 pages; 5000 leaves a wide margin while still
 *  stopping a pathological root directory from paging forever. */
const DEFAULT_MAX_LIST_TOTAL = 5000;
/** Gentle pacing between page fetches (逆鳞 — same reason as 115's). */
const DEFAULT_LIST_PAGE_DELAY_MS = 250;
const DEFAULT_POLL_ATTEMPTS = 12;
const DEFAULT_POLL_DELAY_MS = 800;
const DEFAULT_HTTP_TIMEOUT_MS = 20_000;

/** Quark's "require login" code — the dead-cookie signal (HTTP 401, code 31001).
 *  UC uses the SAME code (verified live 2026-10-23: `401 {"code":31001,
 *  "message":"require login [guest]"}`), so one constant covers the family. */
const FAMILY_AUTH_CODE = 31001;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface QuarkHttpInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type QuarkFetchJson = (url: string, init: QuarkHttpInit) => Promise<unknown>;
export type QuarkFetchDownloadResponse = (
  url: string,
  init: QuarkHttpInit,
) => Promise<{ body: unknown; setCookies: string[] }>;

export interface QuarkCookieClientOptions {
  cookie: string;
  /** 巡影的网盘存储 id（connected_storages.id）。多夸克账号时用它查
   *  MEDIA_TRACK_QUARK_GATEWAY_MAP，决定该存储对应的 SmartStrm 存储名。 */
  storageId?: string;
  /** Which family member to talk to. Defaults to 夸克 (back-compat: every caller
   *  written before UC existed passes only a cookie). */
  profile?: CloudDriveProfile;
  fetchJson?: QuarkFetchJson;
  /** Optional header-aware transport for `/file/download`, which rotates `__puus`
   *  via `Set-Cookie`. Defaults to real fetch when `fetchJson` is not injected. */
  fetchDownloadResponse?: QuarkFetchDownloadResponse;
  userAgent?: string;
  /** Injectable sleep between task-poll attempts (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  pollAttempts?: number;
  pollDelayMs?: number;
  /** Page size for `file/sort` (default 50 — Quark's own web client value). */
  listPageSize?: number;
  /** Stitch pages up to this many entries; beyond it, fail loud (default 5000). */
  maxListTotal?: number;
  /** Delay between page fetches (逆鳞 spacing); 0 in tests (default 250ms). */
  listPageDelayMs?: number;
}

/** A directory listing entry (file/sort). `dir:true` = directory. */
export interface QuarkItem {
  fid?: string;
  file_name?: string;
  dir?: boolean;
  size?: number | string;
  file_type?: number;
}

/** A share-detail entry — carries the share_fid_token needed to save it. */
export interface QuarkShareItem extends QuarkItem {
  share_fid_token?: string;
}

/**
 * The cookie is dead (logged in elsewhere / expired). Quark and UC both signal
 * this as HTTP 401 + `{code:31001, message:"require login [guest]"}`. Distinct
 * from a bad-param failure so the worker can FREEZE the drive on this
 * specifically. Mirrors Pan115AuthError.
 */
export class QuarkAuthError extends Error {
  readonly code: number | null;
  constructor(message: string, code: number | null = null) {
    super(message);
    this.name = "QuarkAuthError";
    this.code = code;
  }
}

export function isQuarkAuthError(error: unknown): error is QuarkAuthError {
  return error instanceof QuarkAuthError;
}

/** Family-neutral alias — UC and 夸克 throw the SAME error class, so brand-DSL
 *  code reads better as `isCloudDriveAuthError`. One class, not two: the worker
 *  freezes the drive on it either way, and `storage-auth-error.ts` already
 *  aggregates by brand. */
export const CloudDriveAuthError = QuarkAuthError;
export const isCloudDriveAuthError = isQuarkAuthError;

export class QuarkCookieClient {
  private readonly cookie: string;
  private readonly storageId: string | undefined;
  private readonly profile: CloudDriveProfile;
  private readonly fetchJson: QuarkFetchJson;
  private readonly fetchDownloadResponse: QuarkFetchDownloadResponse;
  private readonly userAgent: string;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly pollAttempts: number;
  private readonly pollDelayMs: number;
  private readonly listPageSize: number;
  private readonly maxListTotal: number;
  private readonly listPageDelayMs: number;

  constructor(options: QuarkCookieClientOptions) {
    const cookie = normalizeCookie(options.cookie);
    if (!cookie) {
      throw new Error("QUARK_COOKIE is required to create QuarkCookieClient");
    }
    this.cookie = cookie;
    this.storageId = options.storageId;
    this.profile = options.profile ?? QUARK_PROFILE;
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.fetchDownloadResponse =
      options.fetchDownloadResponse ??
      (options.fetchJson
        ? async (url, init) => ({ body: await this.fetchJson(url, init), setCookies: [] })
        : defaultFetchDownloadResponse);
    this.userAgent = options.userAgent ?? this.profile.userAgent;
    this.sleepFn = options.sleep ?? sleep;
    this.pollAttempts = options.pollAttempts ?? DEFAULT_POLL_ATTEMPTS;
    this.pollDelayMs = options.pollDelayMs ?? DEFAULT_POLL_DELAY_MS;
    this.listPageSize = options.listPageSize ?? DEFAULT_LIST_PAGE_SIZE;
    this.maxListTotal = options.maxListTotal ?? DEFAULT_MAX_LIST_TOTAL;
    this.listPageDelayMs = options.listPageDelayMs ?? DEFAULT_LIST_PAGE_DELAY_MS;
  }

  /** ALL immediate children of a directory (file/sort, stitched across pages).
   *
   *  Quark's `file/sort` returns at most `_size` entries per call (50 by default),
   *  so a 204-episode season pack needs 5 calls. Stopping at the first page is
   *  silent data loss: `listVideoFiles` would only ever see 50 files, and
   *  `episode_copies` would get file_ids for 50 of 204 episodes with no error
   *  anywhere (observed live 2026-12-18 on 凡人修仙传 S01).
   *
   *  `maxListTotal` fails loud rather than paging forever; `page`/`size` remain
   *  for callers that genuinely want a single page. */
  async listItems(input: {
    directoryId: string;
    page?: number;
    size?: number;
    /** Caller-requested truncation: stop after this many entries, no error.
     *  Omit to stitch the WHOLE directory (the default, and what every executor
     *  call site needs). */
    maxItems?: number;
  }): Promise<QuarkItem[]> {
    const size = input.size ?? this.listPageSize;
    const firstPage = input.page ?? 1;
    const items: QuarkItem[] = [];
    for (let page = firstPage; ; page += 1) {
      if (page > firstPage && this.listPageDelayMs > 0) {
        await this.sleepFn(this.listPageDelayMs);
      }
      const { items: pageItems, total } = await this.listItemsPage(input.directoryId, page, size);
      items.push(...pageItems);
      // A short page is the end of the directory (a lying total cannot loop us forever).
      if (pageItems.length < size) break;
      if (input.maxItems !== undefined && items.length >= input.maxItems) break;
      if (Number.isFinite(total) && items.length >= total) break;
      if (items.length >= this.maxListTotal) {
        throw new Error(
          `${this.errCode("LIST_TOO_LARGE")}: pdir_fid=${input.directoryId}; ` +
            `total=${Number.isFinite(total) ? total : "?"}; limit=${this.maxListTotal}`,
        );
      }
    }
    return items;
  }

  /** One `file/sort` page plus the directory's advertised total. */
  private async listItemsPage(
    directoryId: string,
    page: number,
    size: number,
  ): Promise<{ items: QuarkItem[]; total: number }> {
    const response = await this.getJson("/1/clouddrive/file/sort", [
      ["pdir_fid", directoryId],
      ["_page", String(page)],
      ["_size", String(size)],
      ["_fetch_total", "1"],
      ["_sort", "file_type:asc,updated_at:desc"],
    ]);
    const data = unwrap(response, this.errCode("LIST_ITEMS_FAILED"));
    const total = numberValue(recordValue(recordValue(response, "metadata"), "_total"));
    return { items: listFrom(data), total };
  }

  /** A single file/directory's identity incl. its immediate parent (pdir_fid).
   *  Quark has no one-shot breadcrumb, so the executor walks pdir_fid up to a
   *  write-scope root with these calls. */
  async getFileInfo(fid: string): Promise<{ fid: string; file_name: string; pdir_fid: string; dir: boolean }> {
    const response = await this.getJson("/1/clouddrive/file/info", [["fid", fid]]);
    const data = unwrap(response, this.errCode("FILE_INFO_FAILED"));
    return {
      fid: stringValue(recordValue(data, "fid")),
      file_name: stringValue(recordValue(data, "file_name")),
      pdir_fid: stringValue(recordValue(data, "pdir_fid")),
      dir: recordValue(data, "dir") === true,
    };
  }

  async createFolder(input: { name: string; parentId: string }): Promise<string> {
    const response = await this.postJson("/1/clouddrive/file", {
      pdir_fid: input.parentId,
      file_name: input.name,
      dir_path: "",
      dir_init_lock: false,
    });
    const data = unwrap(response, this.errCode("CREATE_FOLDER_FAILED"));
    const fid = stringValue(recordValue(data, "fid"));
    if (!fid) {
      throw new Error(`${this.errCode("CREATE_FOLDER_FAILED")}: response missing data.fid`);
    }
    return fid;
  }

  /** Step 1 of 转存: exchange a share's pwd_id + passcode for an stoken. */
  async getShareToken(input: { pwd_id: string; passcode: string }): Promise<string> {
    const response = await this.postJson("/1/clouddrive/share/sharepage/token", {
      pwd_id: input.pwd_id,
      passcode: input.passcode,
    });
    const data = unwrap(response, this.errCode("SHARE_TOKEN_FAILED"));
    const stoken = stringValue(recordValue(data, "stoken"));
    if (!stoken) {
      throw new Error(`${this.errCode("SHARE_TOKEN_FAILED")}: response missing data.stoken`);
    }
    return stoken;
  }

  /** Step 2: list the files inside a share (each carries share_fid_token for save).
   *  Stitched across pages exactly like `listItems` — a share whose root holds more
   *  than 50 episodes would otherwise only ever transfer its first page. */
  async listShareDetail(input: {
    pwd_id: string;
    stoken: string;
    pdirFid?: string;
    page?: number;
    size?: number;
    maxItems?: number;
  }): Promise<QuarkShareItem[]> {
    const size = input.size ?? this.listPageSize;
    const firstPage = input.page ?? 1;
    const items: QuarkShareItem[] = [];
    for (let page = firstPage; ; page += 1) {
      if (page > firstPage && this.listPageDelayMs > 0) {
        await this.sleepFn(this.listPageDelayMs);
      }
      const response = await this.getJson("/1/clouddrive/share/sharepage/detail", [
        ["pwd_id", input.pwd_id],
        ["stoken", input.stoken],
        ["pdir_fid", input.pdirFid ?? "0"],
        ["force", "0"],
        ["_page", String(page)],
        ["_size", String(size)],
        ["_fetch_banner", "0"],
        ["_fetch_share", "0"],
        ["_fetch_total", "1"],
        ["_sort", "file_type:asc,updated_at:desc"],
      ]);
      const data = unwrap(response, this.errCode("SHARE_DETAIL_FAILED"));
      const pageItems = listFrom(data) as QuarkShareItem[];
      items.push(...pageItems);
      if (pageItems.length < size) break;
      const total = numberValue(recordValue(recordValue(response, "metadata"), "_total"));
      if (input.maxItems !== undefined && items.length >= input.maxItems) break;
      if (Number.isFinite(total) && items.length >= total) break;
      if (items.length >= this.maxListTotal) {
        throw new Error(
          `${this.errCode("LIST_TOO_LARGE")}: share=${input.pwd_id}; ` +
            `total=${Number.isFinite(total) ? total : "?"}; limit=${this.maxListTotal}`,
        );
      }
    }
    return items;
  }

  /** Step 3: save selected share files into a destination directory; returns task_id. */
  async saveShare(input: {
    fid_list: string[];
    fid_token_list: string[];
    to_pdir_fid: string;
    pwd_id: string;
    stoken: string;
    pdirFid?: string;
  }): Promise<string> {
    const response = await this.postJson("/1/clouddrive/share/sharepage/save", {
      fid_list: input.fid_list,
      fid_token_list: input.fid_token_list,
      to_pdir_fid: input.to_pdir_fid,
      pwd_id: input.pwd_id,
      stoken: input.stoken,
      pdir_fid: input.pdirFid ?? "0",
      scene: "link",
    });
    const data = unwrap(response, this.errCode("SHARE_SAVE_FAILED"));
    const taskId = stringValue(recordValue(data, "task_id"));
    if (!taskId) {
      throw new Error(`${this.errCode("SHARE_SAVE_FAILED")}: response missing data.task_id`);
    }
    return taskId;
  }

  /** Step 4: poll the async task until status===2 (done). false if it never completes. */
  async pollTask(taskId: string, opts?: { maxAttempts?: number }): Promise<boolean> {
    const maxAttempts = opts?.maxAttempts ?? this.pollAttempts;
    for (let i = 0; i < maxAttempts; i++) {
      const response = await this.getJson("/1/clouddrive/task", [
        ["task_id", taskId],
        ["retry_index", String(i)],
      ]);
      const data = unwrap(response, this.errCode("TASK_FAILED"));
      if (numberValue(recordValue(data, "status")) === 2) {
        return true;
      }
      await this.sleepFn(this.pollDelayMs);
    }
    return false;
  }

  /** Delete files (action_type:2 = move to recycle bin, same as 115's rb/delete).
   *  Async on quark — returns a task_id we poll to completion. */
  async deleteFiles(fids: string[]): Promise<void> {
    const response = await this.postJson("/1/clouddrive/file/delete", {
      action_type: 2,
      filelist: fids,
      exclude_fids: [],
    });
    await this.awaitTaskFrom(response, this.errCode("DELETE_FAILED"));
  }

  /** Move files. Async on quark — returns a task_id we poll to completion so the
   *  move is reflected before the caller re-reads the destination. */
  async moveFiles(input: { fids: string[]; to: string }): Promise<void> {
    const response = await this.postJson("/1/clouddrive/file/move", {
      filelist: input.fids,
      to_pdir_fid: input.to,
      exclude_fids: [],
      action_type: 1,
    });
    await this.awaitTaskFrom(response, this.errCode("MOVE_FAILED"));
  }

  /** Unwrap a task-returning response and poll its task_id to completion (if any). */
  private async awaitTaskFrom(response: unknown, genericPrefix: string): Promise<void> {
    const data = unwrap(response, genericPrefix);
    const taskId = stringValue(recordValue(data, "task_id"));
    if (taskId) {
      await this.pollTask(taskId);
    }
  }

  async renameFile(input: { fid: string; name: string }): Promise<void> {
    const response = await this.postJson("/1/clouddrive/file/rename", {
      fid: input.fid,
      file_name: input.name,
    });
    unwrap(response, this.errCode("RENAME_FAILED"));
  }

  /** Query total and used storage capacity (`GET /1/clouddrive/member`).
   *  Note: `totalBytes - usedBytes` can be negative when SVIP expires and total
   *  capacity drops back to 10 GB while existing files still occupy > 1 TB. */
  async getSpace(): Promise<{ totalBytes: number; usedBytes: number } | null> {
    const response = await this.getJson("/1/clouddrive/member", []);
    const data = unwrap(response, this.errCode("SPACE_FAILED"));
    const totalBytes = parseFiniteMetric(recordValue(data, "total_capacity"));
    const usedBytes = parseFiniteMetric(recordValue(data, "use_capacity"));
    if (!Number.isFinite(totalBytes) || !Number.isFinite(usedBytes) || totalBytes <= 0) {
      return null;
    }
    return { totalBytes, usedBytes };
  }

  /** 该存储对应的 SmartStrm 存储名：读 MEDIA_TRACK_QUARK_GATEWAY_MAP
   *  （格式 cs_quark_aaa=quark,cs_quark_bbb=Quark2）。
   *  - 未配置映射表（单账号场景）：默认用 "quark"。
   *  - 已配置映射表且携带 storageId 但未命中：返回 null 跳过网关，避免跨账号误查 "quark"。 */
  private smartStrmStorageName(): string | null {
    const raw = process.env.MEDIA_TRACK_QUARK_GATEWAY_MAP?.trim();
    if (!raw) return "quark";
    if (!this.storageId) return "quark";
    for (const pair of raw.split(",")) {
      const [id, name] = pair.split("=").map((part) => part.trim());
      if (id && name && id === this.storageId) return name;
    }
    console.warn(
      `[quark-gateway] storageId=${this.storageId} not found in MEDIA_TRACK_QUARK_GATEWAY_MAP; falling back to cookie Range proxy`,
    );
    return null;
  }

  /**
   * Resolve a CDN download URL for a Quark/UC file id (`POST /1/clouddrive/file/download`).
   * Live-verified 2026-11-28:
   *  - Quark requires desktop UA (`profile.downloadUserAgent`, Chrome/124 fails code=23018).
   *  - Both Quark and UC return a fresh `__puus` via response `Set-Cookie` that MUST be
   *    merged into the Cookie header sent to the CDN (alongside Referer + desktop UA);
   *    bare players get 403/412, so `supportsRedirect` is `false` (served via Range proxy).
   */
  async getDownloadUrl(input: {
    fileId: string;
    signal?: AbortSignal;
    purpose?: "video" | "subtitle";
  }): Promise<DriveDownloadLink> {
    // 夸克取流直连：仅对夸克视频（非 UC、非外挂字幕）向同 docker 网络的 SmartStrm
    // （夸克网盘TV 驱动）要一次 302，把最终夸克 CDN 地址直接交给播放器 —— 0 字节代理。
    // 开关 = 环境变量 MEDIA_TRACK_QUARK_GATEWAY（如 http://smartstrm:8024），
    // 去掉即回退到下面的 Range 代理逻辑。
    const gwBase = process.env.MEDIA_TRACK_QUARK_GATEWAY?.trim();
    if (gwBase && this.profile.key === "quark" && input.purpose !== "subtitle") {
      const storageName = this.smartStrmStorageName();
      if (storageName) {
        const probeUrl = `${gwBase.replace(/\/$/, "")}/smartstrm_fid/${encodeURIComponent(storageName)}/${encodeURIComponent(input.fileId)}/v.mkv`;
        // SmartStrm 自己到夸克开放接口的读超时是 10s（实测偶发 10s 读超时），
        // 这里给 12s 并对 5xx / 网络超时重试一次；4xx 或非法 Location 立即回退，避免无意义等待。
        let lastFailure = "unknown";
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          if (input.signal?.aborted) {
            throw input.signal.reason ?? new Error("QUARK_GATEWAY_ABORTED");
          }
          try {
            const probe = await fetchWithTimeout(
              probeUrl,
              {
                method: "GET",
                redirect: "manual",
                ...(input.signal ? { signal: input.signal } : {}),
              },
              12000,
            );
            const location = probe.headers.get("location")?.trim() ?? "";
            if (probe.body) {
              try {
                await probe.body.cancel();
              } catch {
                // ignore
              }
            }
            if (probe.status >= 300 && probe.status < 400 && location) {
              try {
                const safeLocation = assertSafeExternalHttpUrl(location, "QUARK_GATEWAY_REDIRECT");
                return {
                  url: safeLocation,
                  headers: {},
                  supportsRedirect: true,
                  ttlMs: 4 * 60 * 1000,
                };
              } catch (locErr) {
                lastFailure = `unsafe redirect location (${locErr instanceof Error ? locErr.message : String(locErr)})`;
                break;
              }
            }
            lastFailure = `HTTP ${probe.status}`;
            // 4xx（存储名不存在 / 鉴权失败 / 文件不存在）重试无意义，立即回退
            if (probe.status >= 400 && probe.status < 500) {
              break;
            }
          } catch (err) {
            if (input.signal?.aborted) {
              throw input.signal.reason ?? err;
            }
            lastFailure = err instanceof Error ? err.message : String(err);
          }
        }
        console.warn(
          `[quark-gateway] fallback to Range proxy (storage=${storageName}${this.storageId ? ` id=${this.storageId}` : ""} reason=${lastFailure})`,
        );
      }
    }
    const downloadUserAgent = this.profile.downloadUserAgent ?? this.profile.userAgent;
    const { body, setCookies } = await this.fetchDownloadResponse(
      `${this.profile.baseUrl}/1/clouddrive/file/download?${this.profile.query}`,
      {
        method: "POST",
        headers: {
          ...this.headers(),
          "User-Agent": downloadUserAgent,
        },
        body: JSON.stringify({ fids: [input.fileId] }),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    let data: unknown;
    try {
      data = unwrap(body, this.errCode("DOWNLOAD_FAILED"));
    } catch (error) {
      if (isQuarkAuthError(error)) {
        throw error;
      }
      if (isFamilyNotFoundError(error)) {
        throw new DriveFileNotFoundError(
          this.profile.key,
          input.fileId,
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
    const items = Array.isArray(data) ? data.filter(isRecord) : isRecord(data) ? [data] : [];
    const first = items[0];
    if (!first) {
      throw new DriveFileNotFoundError(this.profile.key, input.fileId, "empty download response");
    }
    const url = stringValue(recordValue(first, "download_url"));
    if (!url) {
      throw new Error(`${this.errCode("DOWNLOAD_FAILED")}: response missing download_url`);
    }
    const fileName = stringValue(recordValue(first, "file_name"));
    const fileSize = numberValue(recordValue(first, "size"));
    const effectiveCookie = mergeCookies(this.cookie, setCookies);
    return {
      url,
      headers: {
        Cookie: effectiveCookie,
        Referer: this.profile.referer,
        "User-Agent": downloadUserAgent,
      },
      supportsRedirect: false,
      ...(fileName ? { fileName } : {}),
      ...(Number.isFinite(fileSize) && fileSize > 0 ? { fileSize } : {}),
      ttlMs: 10 * 60 * 1000,
    };
  }

  private async getJson(path: string, params: Array<[string, string]>): Promise<unknown> {
    const query = new URLSearchParams(this.profile.query);
    for (const [key, value] of params) {
      query.set(key, value);
    }
    return this.fetchJson(`${this.profile.baseUrl}${path}?${query.toString()}`, {
      method: "GET",
      headers: this.headers(),
    });
  }

  private async postJson(path: string, body: unknown): Promise<unknown> {
    return this.fetchJson(`${this.profile.baseUrl}${path}?${this.profile.query}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
  }

  private errCode(suffix: string): string {
    return `${this.profile.errorPrefix}_${suffix}`;
  }

  private headers(): Record<string, string> {
    return {
      Cookie: this.cookie,
      "User-Agent": this.userAgent,
      Referer: this.profile.referer,
      Origin: this.profile.origin,
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
    };
  }
}

/** Extract the stable family account id from a cookie (`__uid=` preferred,
 *  `__kps=` fallback — both carry the same opaque per-account token). Verified
 *  live that UC uses the identical cookie key names, so one parser serves the
 *  whole family. Keys the instance-wide UNIQUE(provider, provider_uid). */
export function parseCloudDriveUid(cookie: string): string | null {
  const uid = /(?:^|;|\s)__uid=([^;]+)/.exec(cookie);
  if (uid?.[1]) {
    return uid[1].trim();
  }
  const kps = /(?:^|;|\s)__kps=([^;]+)/.exec(cookie);
  return kps?.[1] ? kps[1].trim() : null;
}

/** Back-compat alias — 夸克 callers predate the family rename. */
export const parseQuarkUid = parseCloudDriveUid;

async function defaultFetchDownloadResponse(
  url: string,
  init: QuarkHttpInit,
): Promise<{ body: unknown; setCookies: string[] }> {
  const requestInit: RequestInit = { method: init.method, headers: init.headers };
  if (init.body !== undefined) {
    requestInit.body = init.body;
  }
  if (init.signal !== undefined) {
    requestInit.signal = init.signal;
  }
  const response = await fetchWithTimeout(url, requestInit, DEFAULT_HTTP_TIMEOUT_MS);
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : (() => {
          const single = response.headers.get("set-cookie");
          return single ? splitSetCookieHeader(single) : [];
        })();
  const text = await response.text();
  try {
    return { body: JSON.parse(text) as unknown, setCookies };
  } catch {
    throw new Error(`QUARK_HTTP_FAILED: ${response.status}`);
  }
}

/** Split a comma-joined `Set-Cookie` header without breaking commas inside `Expires=Day, DD Mon YYYY...`.
 *  A comma begins a new cookie iff it is followed by a `name=` pair before any `;` or `,`. */
export function splitSetCookieHeader(header: string): string[] {
  const result: string[] = [];
  let start = 0;
  for (let i = 0; i < header.length; i += 1) {
    if (header[i] !== ",") continue;
    const rest = header.slice(i + 1);
    if (/^\s*[^;,\s=]+\s*=/.test(rest)) {
      const piece = header.slice(start, i).trim();
      if (piece) result.push(piece);
      start = i + 1;
    }
  }
  const tail = header.slice(start).trim();
  if (tail) result.push(tail);
  return result;
}

/** Merge response `Set-Cookie` headers onto an existing cookie string without losing
 *  existing auth cookies. Skips expired/deleted cookies cleanly. */
export function mergeCookies(baseCookie: string, setCookies: readonly string[]): string {
  const jar = new Map<string, string>();
  for (const part of baseCookie.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    jar.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  for (const line of setCookies) {
    const segments = line.split(";").map((s) => s.trim());
    const pair = segments[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    // Skip deletion directives (Max-Age<=0 or Expires in the past) or empty values
    // that would wipe a still-valid cookie (UC empty-cookie lesson).
    const lowerAttrs = segments.slice(1).map((s) => s.toLowerCase());
    const isDeleted = lowerAttrs.some((attr) => {
      if (attr.startsWith("max-age=")) {
        const n = Number(attr.slice("max-age=".length));
        return Number.isFinite(n) && n <= 0;
      }
      if (attr.startsWith("expires=")) {
        const ts = Date.parse(attr.slice("expires=".length));
        return Number.isFinite(ts) && ts <= Date.now();
      }
      return false;
    });
    if (isDeleted) {
      jar.delete(name);
      continue;
    }
    if (value) {
      jar.set(name, value);
    }
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function isFamilyNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /\bcode=(?:41008|41002|23000|23001)\b|file\s*not\s*found|文件不存在|已删除/i.test(error.message);
}

async function defaultFetchJson(url: string, init: QuarkHttpInit): Promise<unknown> {
  const requestInit: RequestInit = { method: init.method, headers: init.headers };
  if (init.body !== undefined) {
    requestInit.body = init.body;
  }
  if (init.signal !== undefined) {
    requestInit.signal = init.signal;
  }
  const response = await fetchWithTimeout(url, requestInit, DEFAULT_HTTP_TIMEOUT_MS);
  // Quark returns its {code:31001} auth body WITH HTTP 401, so parse the JSON
  // regardless of status — the code (not the HTTP status) is the real signal.
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`QUARK_HTTP_FAILED: ${response.status}`);
  }
}

/**
 * Assert `code===0` and return `data`. On the auth code (31001) throw
 * QuarkAuthError so the drive can be frozen; on any other non-zero code throw a
 * generic Error carrying the server message (fail-loud — never a silent success).
 */
function unwrap(response: unknown, genericPrefix: string): unknown {
  const code = numberValue(recordValue(response, "code"));
  if (code === 0) {
    return recordValue(response, "data");
  }
  const message = responseMessage(response);
  if (isAuthFailure(code, message)) {
    // One class for the whole family (see CloudDriveAuthError). The prefix's brand
    // half carries into the message, so logs read UC_AUTH_FAILED on a UC drive.
    throw new QuarkAuthError(`${familyOf(genericPrefix)}_AUTH_FAILED: ${message}`, code);
  }
  throw new Error(`${genericPrefix}: code=${code} ${message}`);
}

/** "QUARK_SHARE_SAVE_FAILED" → "QUARK" (the brand half of an error code). */
function familyOf(errorCode: string): string {
  return errorCode.split("_")[0] ?? errorCode;
}

function isAuthFailure(code: number, message: string): boolean {
  if (code === FAMILY_AUTH_CODE) {
    return true;
  }
  return /require login|未登录|登录|登陆|relogin/i.test(message);
}

function responseMessage(response: unknown): string {
  return stringValue(recordValue(response, "message") ?? recordValue(response, "msg"));
}

function listFrom(data: unknown): QuarkItem[] {
  return arrayValue(recordValue(data, "list")).filter(isRecord) as QuarkItem[];
}

function normalizeCookie(cookie: string | undefined): string {
  const trimmed = cookie?.trim() ?? "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function recordValue(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return "";
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
