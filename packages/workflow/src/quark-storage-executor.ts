/**
 * 阿里云盘族 (Alibaba cloud-drive family) StorageExecutor — serves 夸克 AND UC over
 * the one shared QuarkCookieClient. UC joined 2026-10-23; the two differ only in
 * the client's CloudDriveProfile, so this class takes the profile instead of
 * being copied per brand.
 *
 * Differences from 115:
 *  - 转存 is a share-link chain (token→detail→save→poll). There is NO usable
 *    magnet/offline web API on either family member (UC's is gated behind a
 *    runtime-injected `window.encryption`), so a magnet candidate fails LOUD
 *    (QUARK_NO_MAGNET / UC_NO_MAGNET) instead of being attempted.
 *  - No one-shot breadcrumb, so the write-scope guard walks pdir_fid up
 *    (getFileInfo per hop, ≤ maxWriteScopeDepth) until it reaches a scope root.
 *  - An item is a directory when `dir === true`; files and dirs both key on `fid`.
 */
import type { PackageTreeFile, ResourceCandidate, TransferAttempt, TransferStatus, VerifiedFile } from "./domain.js";
import { episodeCodeFromFileName } from "./episode-code.js";
import type {
  DriveDownloadLink,
  SharePreviewFile,
  SharePreviewListing,
  StorageExecutor,
  UnparsedVideoFile,
} from "./ports.js";
import {
  isQuarkAuthError,
  QUARK_PROFILE,
  UC_PROFILE,
  type CloudDriveProfile,
  type QuarkCookieClient,
  type QuarkItem,
} from "./quark-cookie-client.js";

const MAX_RECURSIVE_COLLECT_DEPTH = 6;
const DEFAULT_MAX_WRITE_SCOPE_DEPTH = 8;
const DEFAULT_MIN_VIDEO_SIZE_BYTES = 10 * 1024 * 1024;
/** UC's folder listing lags ~900ms behind a create (measured 2026-10-23); a
 *  duplicate-name rejection is therefore expected on a re-provision and must be
 *  resolved by re-reading, not by failing. 6 × 400ms ≈ 2.4s, comfortably past
 *  the observed lag without stalling a run on a genuinely broken drive. */
const NAME_CONFLICT_RETRIES = 6;
const NAME_CONFLICT_RETRY_DELAY_MS = 400;
/** Entries per `share/save` call. A whole-season share can list hundreds of files
 *  once `listShareDetail` stitches pages; one oversized fid_list is rejected outright,
 *  so saves go out in bounded batches (each task polled before the next batch). */
const SAVE_SHARE_BATCH_SIZE = 100;

const DEFAULT_VIDEO_EXTENSIONS = [
  ".mp4",
  ".mkv",
  ".avi",
  ".mov",
  ".wmv",
  ".flv",
  ".webm",
  ".m4v",
  ".mpg",
  ".mpeg",
  ".ts",
  ".m2ts",
];

export interface QuarkStorageExecutorOptions {
  client: QuarkCookieClient;
  /** Which family member this drive is. Defaults to 夸克. Drives the fail-loud
   *  error codes and the share-URL parser — never a brand `if` in the body. */
  profile?: CloudDriveProfile;
  /** Directory fids inside which writes/deletes are allowed (the drive's scope
   *  roots: rootCid + Movies/TV/Anime). Empty = allow all (dev only). */
  writeScopeDirectoryIds?: string[];
  /** Directories that may never be removed or recursively listed (root + scope roots). */
  protectedDirectoryIds?: string[];
  minVideoSizeBytes?: number;
  videoExtensions?: string[];
  maxWriteScopeDepth?: number;
  /** Injectable delay between name-conflict re-reads (tests pass a no-op so the
   *  UC settlement wait costs no wall clock — same convention as
   *  QuarkCookieClientOptions.sleep). */
  sleep?: (ms: number) => Promise<void>;
}

interface VideoFact {
  file: VerifiedFile;
  sourceDirectoryId: string;
  sizeBytes: number;
}

export class QuarkStorageExecutor implements StorageExecutor {
  private readonly client: QuarkCookieClient;
  private readonly profile: CloudDriveProfile;
  private readonly writeScopeDirectoryIds: Set<string>;
  /** Verified descendant directory fids cached for this executor's lifetime to avoid
   *  redundant N×depth getFileInfo ancestor walks during multi-file operations (e.g.
   *  batch rename in one Season dir). Invalidated on removeDirectory / deleteFiles. */
  private readonly verifiedScopeCache = new Set<string>();
  private readonly protectedDirectoryIds: Set<string>;
  private readonly minVideoSizeBytes: number;
  private readonly videoExtensions: Set<string>;
  private readonly maxWriteScopeDepth: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private nextTransferNumber = 1;

  constructor(options: QuarkStorageExecutorOptions) {
    this.client = options.client;
    this.profile = options.profile ?? QUARK_PROFILE;
    this.writeScopeDirectoryIds = new Set(options.writeScopeDirectoryIds ?? []);
    this.protectedDirectoryIds = new Set([
      "0",
      ...(options.protectedDirectoryIds ?? []),
      ...(options.writeScopeDirectoryIds ?? []),
    ]);
    this.minVideoSizeBytes = options.minVideoSizeBytes ?? DEFAULT_MIN_VIDEO_SIZE_BYTES;
    this.videoExtensions = new Set(
      (options.videoExtensions ?? DEFAULT_VIDEO_EXTENSIONS).map((ext) => ext.toLowerCase()),
    );
    this.maxWriteScopeDepth = options.maxWriteScopeDepth ?? DEFAULT_MAX_WRITE_SCOPE_DEPTH;
    this.sleepFn =
      options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /** CN-01 read-only share preview: token + sharepage detail WITHOUT saving anything.
   *  Dead / denied / unparseable shares return `unavailable` (never throw); auth errors
   *  still surface so the drive can freeze. Sub-folders are expanded one level, bounded
   *  by `maxRequests` (hitting the bound marks the listing `partial`). */
  async previewShare(input: {
    url: string;
    password?: string;
    maxRequests?: number;
    deadlineAtMs?: number;
  }): Promise<SharePreviewListing> {
    const parsed = parseCloudFamilyShareUrl(input.url, this.profile);
    if (!parsed) return { status: "unavailable", files: [], reason: "unparseable_share_url", requests: 0 };
    const passcode = input.password || parsed.passcode;
    const maxRequests = Math.max(0, input.maxRequests ?? 4);
    const deadlineAtMs = input.deadlineAtMs;
    const pastDeadline = (): boolean => deadlineAtMs !== undefined && Date.now() >= deadlineAtMs;
    if (maxRequests === 0 || pastDeadline()) {
      return {
        status: "partial",
        files: [],
        reason: pastDeadline() ? "preview_deadline" : "request_budget_exhausted",
        requests: 0,
      };
    }
    const files: SharePreviewFile[] = [];
    let requests = 0;
    let truncated = false;
    const sizeOf = (item: QuarkItem): number | undefined => {
      const n = typeof item.size === "number" ? item.size : Number(item.size);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    // CN-03: count ACTUAL HTTP requests — listShareDetail auto-paginates (one call may
    // be several page requests). The bounded variant stops at the remaining cap/deadline.
    const listPaged = async (
      stoken: string,
      pdirFid: string,
    ): Promise<{ items: QuarkItem[]; httpRequests: number; truncated: boolean }> => {
      const remaining = Math.max(0, maxRequests - requests);
      if (typeof this.client.listShareDetailPaged === "function") {
        return this.client.listShareDetailPaged({
          pwd_id: parsed.pwdId,
          stoken,
          pdirFid,
          maxHttpRequests: remaining,
          ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
        });
      }
      const items = await this.client.listShareDetail({ pwd_id: parsed.pwdId, stoken, pdirFid });
      return { items, httpRequests: 1, truncated: false };
    };
    try {
      const stoken = await this.client.getShareToken({ pwd_id: parsed.pwdId, passcode });
      requests += 1;
      const rootPage = await listPaged(stoken, "0");
      const root = rootPage.items;
      requests += rootPage.httpRequests;
      if (rootPage.truncated) truncated = true;
      const folders: Array<{ fid: string; name: string }> = [];
      for (const item of root) {
        const name = item.file_name ?? "";
        if (!name) continue;
        if (item.dir === true) {
          const fid = item.fid ?? "";
          if (fid) folders.push({ fid, name });
          files.push({ path: name, name, isFolder: true });
        } else {
          const sizeBytes = sizeOf(item);
          files.push({ path: name, name, ...(sizeBytes === undefined ? {} : { sizeBytes }) });
        }
      }
      for (const folder of folders) {
        if (requests >= maxRequests || pastDeadline()) {
          truncated = true;
          break;
        }
        const childPage = await listPaged(stoken, folder.fid);
        const children = childPage.items;
        requests += childPage.httpRequests;
        if (childPage.truncated) truncated = true;
        for (const item of children) {
          const name = item.file_name ?? "";
          if (!name) continue;
          const path = `${folder.name}/${name}`;
          if (item.dir === true) {
            files.push({ path, name, isFolder: true });
          } else {
            const sizeBytes = sizeOf(item);
            files.push({ path, name, ...(sizeBytes === undefined ? {} : { sizeBytes }) });
          }
        }
      }
      return { status: truncated ? "partial" : "complete", files, requests };
    } catch (error) {
      if (isQuarkAuthError(error)) throw error;
      return { status: "unavailable", files: [], reason: "share_listing_failed", requests };
    }
  }

  async getSpace(): Promise<{ totalBytes: number; usedBytes: number } | null> {
    if (typeof (this.client as { getSpace?: () => Promise<{ totalBytes: number; usedBytes: number } | null> }).getSpace !== "function") {
      return null;
    }
    return this.client.getSpace();
  }

  async getDownloadUrl(input: { fileId: string; userAgent?: string; signal?: AbortSignal }): Promise<DriveDownloadLink> {
    // Caller UA is intentionally ignored: Quark/UC API rejects non-desktop player UAs
    // (code=23018) and playback always goes through the Range proxy with profile.downloadUserAgent.
    return this.client.getDownloadUrl({
      fileId: input.fileId,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  async createDirectory(input: { name: string; parentId: string }): Promise<string> {
    const safeParentId = await this.assertWithinWriteScope(input.parentId, "create directory");
    // Find-or-create: seasons of one title initialize at different times and must
    // land under the SAME show directory (the family happily makes duplicate folders).
    const items = await this.client.listItems({ directoryId: safeParentId });
    for (const item of items) {
      if (isDirectory(item) && nameOf(item) === input.name) {
        const existingId = idOf(item);
        if (existingId) {
          return existingId;
        }
      }
    }
    try {
      return await this.client.createFolder({ name: input.name, parentId: safeParentId });
    } catch (error) {
      // ⚠️ UC-only (VERIFIED LIVE 2026-10-23): the folder listing is eventually
      // consistent — a dir created moments ago may not appear in the very next
      // listItems, so the pre-list above misses it and the create is rejected as
      // "code=23008 file is doloading[同名冲突]". 夸克 never does this. Re-list
      // (after the server has settled) and adopt the existing dir; rethrow
      // anything that is NOT a name conflict, so real failures stay loud.
      if (!isNameConflict(error)) {
        throw error;
      }
      // Measured live 2026-10-23: UC takes ~900ms to expose a new dir in
      // listItems (polled at 300ms, first hit at the 3rd read) — so ONE re-list
      // is too early. Short bounded poll, then give up loudly.
      for (let attempt = 0; attempt < NAME_CONFLICT_RETRIES; attempt++) {
        await this.sleepFn(NAME_CONFLICT_RETRY_DELAY_MS);
        const after = await this.client.listItems({ directoryId: safeParentId });
        const adopted = after.find((item) => isDirectory(item) && nameOf(item) === input.name);
        const adoptedId = adopted ? idOf(adopted) : "";
        if (adoptedId) {
          return adoptedId;
        }
      }
      throw error;
    }
  }

  async listVideoFiles(directoryId: string): Promise<VerifiedFile[]> {
    const safe = this.assertSafeRecursiveListTarget(directoryId, "list videos in");
    const videos = await this.collectVideos(safe, safe);
    return videos.map((v) => v.file);
  }

  async listUnparsedVideoFiles(directoryId: string): Promise<UnparsedVideoFile[]> {
    const safe = this.assertSafeRecursiveListTarget(directoryId, "list unparsed videos in");
    return this.collectUnparsedVideos(safe);
  }

  async renameFile(input: { directoryId: string; fileId: string; newName: string }): Promise<void> {
    await this.assertWithinWriteScope(input.directoryId, "rename file");
    await this.client.renameFile({ fid: input.fileId, name: input.newName });
  }

  async transfer(input: {
    workflowRunId: string;
    directoryId: string;
    candidate: ResourceCandidate;
  }): Promise<TransferAttempt> {
    const url = stringValue(input.candidate.providerPayload["url"]);
    // Magnet has no web API on quark — fail LOUD so the caller never thinks a
    // magnet "could have" worked; it must pick a quark share-link candidate.
    if (input.candidate.type === "magnet" || url.startsWith("magnet:")) {
      throw new Error(
        `${this.profile.errorPrefix}_NO_MAGNET: ${this.profile.label}不支持磁力链接转存(无可用 web 离线 API);请改用${this.profile.label}分享链候选`,
      );
    }

    const safeDirectoryId = await this.assertWithinWriteScope(input.directoryId, "transfer");
    const before = new Set((await this.listVideoFiles(safeDirectoryId)).map((f) => f.id));

    let providerMessage = "";
    try {
      const parsed = parseCloudFamilyShareUrl(url, this.profile);
      if (!parsed) {
        throw new Error(
          `${this.profile.errorPrefix}_TRANSFER_FAILED: unparseable ${this.profile.label} share url: ${url.slice(0, 60)}`,
        );
      }
      const passcode = stringValue(input.candidate.providerPayload["password"]) || parsed.passcode;
      const stoken = await this.client.getShareToken({ pwd_id: parsed.pwdId, passcode });
      const shareItems = await this.client.listShareDetail({ pwd_id: parsed.pwdId, stoken, pdirFid: "0" });
      // Pair fid with its own token — two independent maps would silently mis-pair a
      // share whose entries are not all transferable.
      const pairs = shareItems
        .map((i) => ({ fid: stringValue(i.fid), token: stringValue(i.share_fid_token) }))
        .filter((p) => p.fid && p.token);
      if (pairs.length === 0) {
        throw new Error(`${this.profile.errorPrefix}_TRANSFER_FAILED: share has no transferable files`);
      }
      // A whole-season share can now list hundreds of entries (listShareDetail stitches
      // pages). Save in bounded batches so one oversized fid_list cannot fail the
      // transfer outright; every batch's task is polled before the next.
      for (let i = 0; i < pairs.length; i += SAVE_SHARE_BATCH_SIZE) {
        const batch = pairs.slice(i, i + SAVE_SHARE_BATCH_SIZE);
        const taskId = await this.client.saveShare({
          fid_list: batch.map((p) => p.fid),
          fid_token_list: batch.map((p) => p.token),
          to_pdir_fid: safeDirectoryId,
          pwd_id: parsed.pwdId,
          stoken,
        });
        await this.client.pollTask(taskId);
      }
    } catch (error) {
      // Auth failures must surface so the worker freezes the drive — never absorbed.
      if (isQuarkAuthError(error)) {
        throw error;
      }
      // Any other failure (dead/expired share, bad params) is a FAILED attempt
      // with a loud message; the agent moves to the next candidate.
      providerMessage = error instanceof Error ? error.message : String(error);
    }

    const after = await this.listVideoFiles(safeDirectoryId);
    const materializedFileIds = after.filter((f) => !before.has(f.id)).map((f) => f.id);
    const status: TransferStatus = providerMessage
      ? "failed"
      : materializedFileIds.length > 0
        ? "succeeded"
        : "no_target_change";

    const attempt: TransferAttempt = {
      id: `${input.workflowRunId}_transfer_${this.nextTransferNumber}`,
      workflowRunId: input.workflowRunId,
      candidateId: input.candidate.id,
      status,
      providerMessage:
        providerMessage ||
        (status === "no_target_change" ? "转存完成但目标目录未出现新视频" : ""),
      materializedFileIds,
    };
    this.nextTransferNumber += 1;
    return attempt;
  }

  async flattenDirectory(directoryId: string): Promise<{ moved: string[]; removed: string[] }> {
    const safeDirectoryId = await this.assertWithinWriteScope(directoryId, "flatten directory");
    const videos = await this.collectVideos(safeDirectoryId, safeDirectoryId);
    const moveCandidates = videos.filter(
      (v) => v.sourceDirectoryId !== safeDirectoryId && v.sizeBytes >= this.minVideoSizeBytes,
    );
    const moved = moveCandidates.map((v) => v.file.providerFileId);
    if (moved.length > 0) {
      await this.client.moveFiles({ fids: moved, to: safeDirectoryId });
    }

    const rootItems = await this.client.listItems({ directoryId: safeDirectoryId });
    const removableDirectoryIds: string[] = [];
    for (const item of rootItems) {
      if (!isDirectory(item)) {
        continue;
      }
      const childId = idOf(item);
      if (!childId) {
        continue;
      }
      if (!(await this.directoryContainsLargeVideo(childId))) {
        removableDirectoryIds.push(childId);
      }
    }
    if (removableDirectoryIds.length > 0) {
      await this.client.deleteFiles(removableDirectoryIds);
      for (const id of removableDirectoryIds) {
        this.verifiedScopeCache.delete(id);
      }
    }
    return { moved, removed: removableDirectoryIds };
  }

  async removeDirectory(directoryId: string): Promise<{ removed: boolean }> {
    const safe = await this.assertWithinWriteScope(directoryId, "remove directory");
    if (this.protectedDirectoryIds.has(safe)) {
      throw new Error(`SAFETY_VIOLATION: refusing to remove protected/root directory fid=${safe}`);
    }
    await this.client.deleteFiles([safe]);
    this.verifiedScopeCache.delete(safe);
    return { removed: true };
  }

  async listTree(input: { directoryId: string; maxDepth?: number }): Promise<PackageTreeFile[]> {
    const safeRoot = this.assertSafeRecursiveListTarget(input.directoryId, "walk the tree of");
    const maxDepth = input.maxDepth ?? 6;
    const results: PackageTreeFile[] = [];
    const walk = async (dirId: string, prefix: string, depth: number): Promise<void> => {
      if (depth > maxDepth) {
        return;
      }
      const items = await this.client.listItems({ directoryId: dirId });
      for (const item of items) {
        const name = nameOf(item);
        if (isDirectory(item)) {
          const childId = idOf(item);
          if (childId) {
            await walk(childId, `${prefix}${name}/`, depth + 1);
          }
          continue;
        }
        const providerFileId = idOf(item);
        if (!providerFileId) {
          continue;
        }
        results.push({ path: `${prefix}${name}`, providerFileId, sizeBytes: sizeOf(item) });
      }
    };
    await walk(safeRoot, "", 1);
    return results;
  }

  async listSubdirectories(input: {
    directoryId: string;
    maxDepth?: number;
  }): Promise<Array<{ id: string; path: string }>> {
    const safeRoot = this.assertSafeRecursiveListTarget(input.directoryId, "list subdirectories of");
    const maxDepth = input.maxDepth ?? 6;
    const results: Array<{ id: string; path: string }> = [];
    const walk = async (dirId: string, prefix: string, depth: number): Promise<void> => {
      if (depth > maxDepth) {
        return;
      }
      const items = await this.client.listItems({ directoryId: dirId });
      for (const item of items) {
        if (!isDirectory(item)) {
          continue;
        }
        const childId = idOf(item);
        if (!childId) {
          continue;
        }
        const path = `${prefix}${nameOf(item)}`;
        results.push({ id: childId, path });
        await walk(childId, `${path}/`, depth + 1);
      }
    };
    await walk(safeRoot, "", 1);
    return results;
  }

  async listChildDirectories(directoryId: string): Promise<Array<{ id: string; name: string }>> {
    const items = await this.client.listItems({ directoryId });
    const dirs: Array<{ id: string; name: string }> = [];
    for (const item of items) {
      if (!isDirectory(item)) {
        continue;
      }
      const id = idOf(item);
      if (id) {
        dirs.push({ id, name: nameOf(item) });
      }
    }
    return dirs;
  }

  async moveFiles(input: { fileIds: string[]; targetDirectoryId: string }): Promise<{ moved: string[] }> {
    if (input.fileIds.length === 0) {
      return { moved: [] };
    }
    const safeTargetId = await this.assertWithinWriteScope(input.targetDirectoryId, "move files into");
    await this.client.moveFiles({ fids: input.fileIds, to: safeTargetId });
    return { moved: input.fileIds };
  }

  async deleteFiles(input: { directoryId: string; fileIds: string[] }): Promise<{ deleted: string[] }> {
    if (input.fileIds.length === 0) {
      return { deleted: [] };
    }
    const safeDirectoryId = await this.assertWithinWriteScope(input.directoryId, "delete files");
    await this.assertFilesBelongToDirectory(safeDirectoryId, input.fileIds);
    await this.client.deleteFiles(input.fileIds);
    return { deleted: input.fileIds };
  }

  private async directoryContainsLargeVideo(directoryId: string): Promise<boolean> {
    const videos = await this.collectVideos(directoryId, directoryId);
    return videos.some((v) => v.sizeBytes >= this.minVideoSizeBytes);
  }

  private async collectVideos(rootId: string, currentId: string, depth = 1): Promise<VideoFact[]> {
    if (depth > MAX_RECURSIVE_COLLECT_DEPTH) {
      return [];
    }
    const items = await this.client.listItems({ directoryId: currentId });
    const videos: VideoFact[] = [];
    for (const item of items) {
      if (isDirectory(item)) {
        const childId = idOf(item);
        if (childId) {
          videos.push(...(await this.collectVideos(rootId, childId, depth + 1)));
        }
        continue;
      }
      const file = verifiedFileFromItem(item, rootId, this.videoExtensions);
      if (file) {
        videos.push({ file, sourceDirectoryId: currentId, sizeBytes: file.sizeBytes });
      }
    }
    return videos;
  }

  private async collectUnparsedVideos(directoryId: string, depth = 1): Promise<UnparsedVideoFile[]> {
    if (depth > MAX_RECURSIVE_COLLECT_DEPTH) {
      return [];
    }
    const items = await this.client.listItems({ directoryId });
    const unparsed: UnparsedVideoFile[] = [];
    for (const item of items) {
      if (isDirectory(item)) {
        const childId = idOf(item);
        if (childId) {
          unparsed.push(...(await this.collectUnparsedVideos(childId, depth + 1)));
        }
        continue;
      }
      const name = nameOf(item);
      if (!isVideoName(name, this.videoExtensions) || episodeCodeFromFileName(name) !== null) {
        continue;
      }
      const providerFileId = idOf(item);
      if (!providerFileId) {
        continue;
      }
      unparsed.push({ providerFileId, name, sizeBytes: sizeOf(item) });
    }
    return unparsed;
  }

  /** Verify against the FULL tree (listTree), not listVideoFiles: the agent's
   *  eyes (inspectStaging/inspectTargetDir) see every file, and cleanup targets
   *  are mostly NON-video (extra subtitles, ads, nfo). Verifying videos-only made
   *  deleting a subtitle impossible on every drive — caught live 2026-07-02 on
   *  光鸭 (黑客帝国3 cleanup refused twice). */
  private async assertFilesBelongToDirectory(directoryId: string, fileIds: string[]): Promise<void> {
    const verified = new Set((await this.listTree({ directoryId })).map((f) => f.providerFileId));
    const unverified = fileIds.filter((id) => !verified.has(id));
    if (unverified.length === 0) {
      return;
    }
    throw new Error(
      "SAFETY_VIOLATION: refusing to delete unverified file ids from target directory; " +
        `fid=${directoryId}; fileIds=${unverified.join(",")}`,
    );
  }

  /** Refuse recursive listing of root/scope-root dirs (huge scan / 风控 risk). */
  private assertSafeRecursiveListTarget(directoryId: string, action: string): string {
    const normalized = normalizeId(directoryId);
    if (this.protectedDirectoryIds.has(normalized)) {
      throw new Error(
        `SAFETY_VIOLATION: refusing to recursively ${action} protected directory fid=${normalized}`,
      );
    }
    return normalized;
  }

  /**
   * Walk pdir_fid up from the target until a write-scope root is reached. The
   * target itself being a scope root counts. Quark has no breadcrumb endpoint, so
   * this is N getFileInfo calls (N = tree depth, ≤ maxWriteScopeDepth). Empty
   * scope (dev) allows everything.
   */
  private async assertWithinWriteScope(directoryId: string, action: string): Promise<string> {
    const normalized = normalizeId(directoryId);
    if (this.writeScopeDirectoryIds.size === 0) {
      return normalized;
    }
    if (this.writeScopeDirectoryIds.has(normalized) || this.verifiedScopeCache.has(normalized)) {
      return normalized;
    }
    const visited: string[] = [normalized];
    let cursor = normalized;
    for (let depth = 0; depth < this.maxWriteScopeDepth; depth++) {
      let info;
      try {
        info = await this.client.getFileInfo(cursor);
      } catch (error) {
        if (isQuarkAuthError(error)) {
          throw error;
        }
        throw new Error(`WRITE_SCOPE_VIOLATION: unable to verify ${action} target fid=${normalized}`);
      }
      const parent = info.pdir_fid;
      if (!parent || parent === "0") {
        break;
      }
      if (this.writeScopeDirectoryIds.has(parent) || this.verifiedScopeCache.has(parent)) {
        for (const id of visited) {
          this.verifiedScopeCache.add(id);
        }
        return normalized;
      }
      visited.push(parent);
      cursor = parent;
    }
    throw new Error(
      `WRITE_SCOPE_VIOLATION: refusing to ${action} outside configured write scope; fid=${normalized}`,
    );
  }
}

interface ParsedQuarkShare {
  pwdId: string;
  passcode: string;
}

/** Generic share-URL parser for a family profile:
 *  `https://<host>/s/<pwd_id>[?passcode=xxx]` → its pwd_id + passcode. The host
 *  regex lives in the profile so a lookalike domain can never be mis-parsed. */
export function parseCloudFamilyShareUrl(url: string, profile: CloudDriveProfile): ParsedQuarkShare | null {
  const match = profile.shareHostPattern.exec(url);
  if (!match?.[1]) {
    return null;
  }
  const params = new URLSearchParams(match[2] ?? "");
  return { pwdId: match[1], passcode: params.get("passcode") ?? params.get("pwd") ?? "" };
}

/** `https://pan.quark.cn/s/<pwd_id>[?passcode=xxx]` → its pwd_id + passcode. */
export function parseQuarkShareUrl(url: string): ParsedQuarkShare | null {
  return parseCloudFamilyShareUrl(url, QUARK_PROFILE);
}

/** `https://drive.uc.cn/s/<pwd_id>[?pwd=xxx]` → its pwd_id + passcode. */
export function parseUcShareUrl(url: string): ParsedQuarkShare | null {
  return parseCloudFamilyShareUrl(url, UC_PROFILE);
}

function verifiedFileFromItem(
  item: QuarkItem,
  storageDirectoryId: string,
  videoExtensions: Set<string>,
): VerifiedFile | null {
  const name = nameOf(item);
  if (!isVideoName(name, videoExtensions)) {
    return null;
  }
  const providerFileId = idOf(item);
  if (!providerFileId) {
    return null;
  }
  return {
    id: providerFileId,
    storageDirectoryId,
    name,
    sizeBytes: sizeOf(item),
    episodeCode: episodeCodeFromFileName(name),
    providerFileId,
  };
}

/**
 * The family's duplicate-name rejection. Both members report it as a THROWN
 * Error carrying the server code/message from `unwrap` (never a structured
 * field), so this declares the predicate EXPLICITLY rather than only by
 * message text. UC's live wording is:
 *   `UC_CREATE_FOLDER_FAILED: code=23008 file is doloading[同名冲突]`
 * The Chinese marker is what survives a wording change; `23008` is UC's own
 * conflict code (夸克 uses a different one, hence both arms).
 */
function isNameConflict(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message;
  if (/同名冲突|已存在|already exists/i.test(message)) {
    return true;
  }
  return /\bcode=23008\b/.test(message);
}

function isDirectory(item: QuarkItem): boolean {
  return item.dir === true;
}

function idOf(item: QuarkItem): string {
  return stringValue(item.fid);
}

function nameOf(item: QuarkItem): string {
  return stringValue(item.file_name);
}

function sizeOf(item: QuarkItem): number {
  return numberValue(item.size);
}

function isVideoName(name: string, videoExtensions: Set<string>): boolean {
  const lower = name.toLowerCase();
  return [...videoExtensions].some((ext) => lower.endsWith(ext));
}

function normalizeId(directoryId: string): string {
  const normalized = directoryId.trim();
  if (!normalized) {
    throw new Error("directoryId must not be empty");
  }
  return normalized;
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
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}
