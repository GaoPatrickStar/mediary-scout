import type { StorageExecutor } from "./ports.js";
import { extractExternalIdsFromPath } from "./external-id-lookup.js";

function folderYear(year: number | string | null | undefined): string {
  if (year === null || year === undefined || year === "" || year === 0 || year === "0") {
    return "—";
  }
  return String(year);
}

/** Canonical cloud folder name for a title root under Movies/TV/Anime. */
export function mediaLibraryFolderName(input: {
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): string {
  return `${input.title} (${folderYear(input.year)}) {tmdb-${input.tmdbId}}`;
}

/**
 * Extract the embedded TMDB ID from a media library folder name.
 *
 * Recognizes canonical `{tmdb-N}` as well as Emby/Jellyfin/MoviePilot variants
 * (`{tmdbid-N}`, `{tmdb=N}`, `[tmdbid=N]`, `[tmdb-N]`, `(tmdb-N)`).
 * Returns null for legacy `Title (Year)` names with no explicit TMDB tag.
 */
export function tmdbIdFromMediaLibraryFolderName(name: string): number | null {
  const trimmed = name.trim();
  const canonical = /\{tmdb-(\d+)\}$/i.exec(trimmed);
  if (canonical?.[1]) {
    const tmdbId = Number(canonical[1]);
    return Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : null;
  }
  const extracted = extractExternalIdsFromPath(trimmed).tmdbId;
  return extracted !== undefined && Number.isSafeInteger(extracted) && extracted > 0 ? extracted : null;
}

/** Pre-tmdb-suffix name. Kept so existing pan folders are reused, not duplicated. */
export function legacyMediaLibraryFolderName(input: {
  title: string;
  year: number | string | null | undefined;
}): string {
  return `${input.title} (${folderYear(input.year)})`;
}

/**
 * Find-or-create the title root under a category parent.
 *
 * Match order:
 *  1. Exact canonical `{tmdb-N}` folder name (`Title (Year) {tmdb-N}`);
 *  2. Any existing folder carrying the same TMDB ID (prevents duplicate directories
 *     when TMDB later receives a localized Chinese title or year update, or when an
 *     existing `[tmdbid=N]` / `{tmdbid-N}` folder is already present);
 *  3. Legacy `Title (Year)` folder name (reused without auto-renaming).
 */
export async function findExistingMediaLibraryDirectory(input: {
  executor: Pick<StorageExecutor, "listChildDirectories">;
  parentId: string;
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): Promise<string | null> {
  const preferred = mediaLibraryFolderName({
    title: input.title,
    year: input.year,
    tmdbId: input.tmdbId,
  });
  const legacy = legacyMediaLibraryFolderName({ title: input.title, year: input.year });

  const children = await input.executor.listChildDirectories(input.parentId);
  const hitPreferred = children.find((child) => child.name === preferred);
  if (hitPreferred) return hitPreferred.id;
  if (Number.isSafeInteger(input.tmdbId) && input.tmdbId > 0) {
    const idMatches = children.filter(
      (child) => tmdbIdFromMediaLibraryFolderName(child.name) === input.tmdbId,
    );
    if (idMatches.length > 0) {
      const canonicalStyle = idMatches.find((child) => /\{tmdb-\d+\}$/i.test(child.name.trim()));
      return (canonicalStyle ?? idMatches[0]!).id;
    }
  }
  const hitLegacy = children.find((child) => child.name === legacy);
  if (hitLegacy) return hitLegacy.id;
  return null;
}

export async function ensureMediaLibraryDirectory(input: {
  executor: Pick<StorageExecutor, "createDirectory" | "listChildDirectories">;
  parentId: string;
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): Promise<string> {
  const existing = await findExistingMediaLibraryDirectory(input);
  if (existing) return existing;
  const preferred = mediaLibraryFolderName({
    title: input.title,
    year: input.year,
    tmdbId: input.tmdbId,
  });
  return input.executor.createDirectory({ name: preferred, parentId: input.parentId });
}
