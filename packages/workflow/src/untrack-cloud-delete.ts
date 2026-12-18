/**
 * Cloud-side deletion for 取消追踪 + 同时删除网盘文件.
 *
 * Runs AFTER `untrackTitle` has committed the DB rows (never before): a cloud delete
 * can take seconds (quark/tianyi async tasks) and may fail halfway, and a committed
 * untrack first means no patrol / queue worker / replace request can re-land the
 * episodes in the deletion window ("回魂").
 *
 * Every drive is resolved TOP-DOWN from its category roots (tv / anime / movies):
 * `storageDirectoryId` from the DB is NOT trusted as a delete target — it is empty on
 * many legacy rows, and 123 / 光鸭 / 天翼 only allow deleting directories whose scope
 * was registered by walking from the category root (`derivedScopeIds`).
 *
 * A work directory is matched by its authoritative `{tmdb-<id>}` suffix. A legacy
 * directory without the suffix (`片名 (年份)`) is deleted only when the snapshot
 * proves it is the same directory (recorded season dir id inside it) — otherwise the
 * drive is reported as `skipped_unverified_legacy` and nothing is removed.
 */
import type { StorageExecutor } from "./ports.js";
import type { UntrackDeletionSnapshot } from "./repository.js";
import { isBrandStorageAuthError } from "./storage-auth-error.js";

export type UntrackCloudDeleteOutcome =
  | "deleted"
  | "already_absent"
  | "skipped_frozen"
  | "skipped_unverified_legacy"
  | "failed";

export interface UntrackCloudDeleteTarget {
  storageId: string;
  provider: string;
  label: string;
  /** `connected_storages.status` — only an `active` drive is touched. */
  status: string;
  snapshot: UntrackDeletionSnapshot;
  /** The drive's category roots (tv / anime / movies) to walk from, already filtered. */
  categoryCids: readonly string[];
  /** Seasons of the same work still tracked on this drive after the untrack: 0 → the
   *  work directory may be removed once it is a completely empty shell. */
  remainingTrackedSeasonsOnDrive: number;
  executor: StorageExecutor;
}

export interface UntrackCloudDeleteDriveResult {
  storageId: string;
  provider: string;
  label: string;
  outcome: UntrackCloudDeleteOutcome;
  /** Path of what was removed, e.g. `电视剧/现在就出发 (2023) {tmdb-231620}/Season 04`. */
  targetPath?: string;
  error?: string;
  /** True when the failure was a dead credential (cookie/token) — surface as frozen. */
  authError?: boolean;
}

export interface UntrackCloudDeleteResult {
  perDrive: UntrackCloudDeleteDriveResult[];
}

const SEASON_DIR_RE = /^season\s*0*(\d+)$/i;

function tmdbTag(tmdbId: number): string {
  return `{tmdb-${tmdbId}}`;
}

function normalizeDirName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[（]/g, "(")
    .replace(/[）]/g, ")");
}

function seasonDirName(seasonNumber: number): string {
  return `Season ${String(seasonNumber).padStart(2, "0")}`;
}

function sanitizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Remove the season dirs (or the whole work dir) of one drive. Never throws. */
async function deleteOnOneDrive(
  target: UntrackCloudDeleteTarget,
): Promise<UntrackCloudDeleteDriveResult> {
  const base = { storageId: target.storageId, provider: target.provider, label: target.label };
  if (target.status !== "active") {
    return { ...base, outcome: "skipped_frozen" };
  }
  const { executor, snapshot } = target;
  const categoryCids = [...new Set(target.categoryCids.filter((cid) => cid.trim().length > 0))];
  if (categoryCids.length === 0) {
    return { ...base, outcome: "failed", error: "网盘没有可用的分类目录（movies/tv/anime）" };
  }
  try {
    const snapshotDirIds = new Set(
      snapshot.seasons.map((s) => s.storageDirectoryId).filter((id) => id.trim().length > 0),
    );
    const legacyNames = new Set<string>(
      [snapshot.title.title, snapshot.title.year ? `${snapshot.title.title} (${snapshot.title.year})` : null]
        .filter((v): v is string => Boolean(v))
        .map(normalizeDirName),
    );

    // 1) Walk the category roots top-down: exact `{tmdb-N}` match first.
    let workDir: { id: string; name: string; category: string } | null = null;
    let unverifiedLegacy: { id: string; name: string; category: string } | null = null;
    for (const cid of categoryCids) {
      const children = await executor.listChildDirectories(cid);
      const exact = children.find((child) =>
        child.name.toLowerCase().includes(tmdbTag(snapshot.title.tmdbId).toLowerCase()),
      );
      if (exact) {
        workDir = { ...exact, category: cid };
        break;
      }
      const legacy = children.find((child) => legacyNames.has(normalizeDirName(child.name)));
      if (legacy && !unverifiedLegacy) {
        unverifiedLegacy = { ...legacy, category: cid };
      }
    }

    // 2) Legacy dir without `{tmdb-N}`: only when the snapshot proves it is the same dir.
    if (!workDir && unverifiedLegacy) {
      let verified = snapshotDirIds.has(unverifiedLegacy.id);
      if (!verified && snapshotDirIds.size > 0) {
        const subdirs = await executor.listChildDirectories(unverifiedLegacy.id);
        verified = subdirs.some((child) => snapshotDirIds.has(child.id));
      }
      if (!verified) {
        return { ...base, outcome: "skipped_unverified_legacy" };
      }
      workDir = unverifiedLegacy;
    }
    if (!workDir) {
      return { ...base, outcome: "already_absent" };
    }

    const workPath = workDir.name;

    // 3) Whole work (movie / whole show): remove the work directory.
    if (snapshot.wholeTitle) {
      await executor.removeDirectory(workDir.id);
      return { ...base, outcome: "deleted", targetPath: workPath };
    }

    // 4) Single season(s): only the matching Season NN directory.
    const seasonChildren = await executor.listChildDirectories(workDir.id);
    const removed: string[] = [];
    for (const season of snapshot.seasons) {
      const standard = seasonDirName(season.seasonNumber);
      const byName = seasonChildren.find(
        (child) => normalizeDirName(child.name) === normalizeDirName(standard),
      );
      // Fallback: the recorded directory id, only when its name is not another season's.
      const byId = seasonChildren.find(
        (child) =>
          child.id === season.storageDirectoryId &&
          (SEASON_DIR_RE.exec(child.name)?.[1] === undefined ||
            Number(SEASON_DIR_RE.exec(child.name)?.[1]) === season.seasonNumber),
      );
      const dir = byName ?? byId;
      if (!dir) continue;
      await executor.removeDirectory(dir.id);
      removed.push(`${workPath}/${dir.name}`);
    }
    if (removed.length === 0) {
      return { ...base, outcome: "already_absent" };
    }

    // 5) Empty-shell cleanup: only when nothing else of this work is tracked on this
    //    drive AND the work dir really holds no files / subdirectories left.
    if (target.remainingTrackedSeasonsOnDrive === 0) {
      const [tree, left] = await Promise.all([
        executor.listTree({ directoryId: workDir.id, maxDepth: 1 }),
        executor.listChildDirectories(workDir.id),
      ]);
      if (tree.length === 0 && left.length === 0) {
        await executor.removeDirectory(workDir.id);
      }
    }

    return { ...base, outcome: "deleted", targetPath: removed.join(" , ") };
  } catch (error) {
    const authError = isBrandStorageAuthError(error);
    return { ...base, outcome: "failed", error: sanitizeError(error), ...(authError ? { authError } : {}) };
  }
}

/** Delete the cloud files of already-untracked works/seasons, one drive at a time.
 *  A drive that fails never aborts the others; every outcome is reported per drive. */
export async function deleteUntrackedCloudFiles(input: {
  targets: readonly UntrackCloudDeleteTarget[];
}): Promise<UntrackCloudDeleteResult> {
  const perDrive: UntrackCloudDeleteDriveResult[] = [];
  for (const target of input.targets) {
    perDrive.push(await deleteOnOneDrive(target));
  }
  return { perDrive };
}
