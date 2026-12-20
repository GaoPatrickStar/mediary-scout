/**
 * CN-01 v1.1 — first-intake integrated source selection from READ-ONLY share listings.
 *
 * Pure, IO-free helpers: budget accounting, SelectionEvidence construction from a share
 * listing, quality comparison (media params > real file names > title; title never
 * proves quality), and deterministic candidate ordering that protects the configured
 * primary drive (123) unless another drive provably wins.
 */

import { buildQualityEvidence, serializeQualityEvidence, compareReliableQuality } from "../media-quality.js";
import {
  episodeCodeFromFileName,
  isNonEpisodeExtraFileName,
  seasonEpisodeCodeFromFileName,
} from "../episode-code.js";
import type { SharePreviewListing } from "../ports.js";
import {
  DEFAULT_CANDIDATE_DRIVE_PRIORITY,
  candidateQualityFromTitle,
  normalizeCandidateDriveBrand,
  type RankableCandidate,
} from "./quality-selection.js";

export type ListingStatus = "complete" | "partial" | "unavailable";
export type EvidenceOrigin = "metadata" | "filename" | "title" | "unknown";

/** Design budget (CN-01): ceilings, not measurements. */
export const SHARE_PREVIEW_BUDGET = {
  maxShares: 4,
  maxRequests: 8,
  maxWallMs: 5000,
  maxConcurrency: 2,
} as const;

/** Per-task preview budget: at most 4 shares, 8 directory requests, 5s wall clock. */
export class SharePreviewBudget {
  private shares = 0;
  private requests = 0;
  private readonly startedAtMs: number;
  private readonly maxShares: number;
  private readonly maxRequests: number;
  private readonly maxWallMs: number;
  private readonly now: () => number;

  constructor(
    options: {
      maxShares?: number;
      maxRequests?: number;
      maxWallMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxShares = options.maxShares ?? SHARE_PREVIEW_BUDGET.maxShares;
    this.maxRequests = options.maxRequests ?? SHARE_PREVIEW_BUDGET.maxRequests;
    this.maxWallMs = options.maxWallMs ?? SHARE_PREVIEW_BUDGET.maxWallMs;
    this.now = options.now ?? (() => Date.now());
    this.startedAtMs = this.now();
  }

  get sharesUsed(): number {
    return this.shares;
  }

  get requestsUsed(): number {
    return this.requests;
  }

  remainingMs(): number {
    return Math.max(0, this.maxWallMs - (this.now() - this.startedAtMs));
  }

  remainingShares(): number {
    return Math.max(0, this.maxShares - this.shares);
  }

  remainingRequests(): number {
    return Math.max(0, this.maxRequests - this.requests);
  }

  canStartShare(): boolean {
    return this.shares < this.maxShares && this.remainingRequests() > 0 && this.remainingMs() > 0;
  }

  canRequest(): boolean {
    return this.remainingRequests() > 0 && this.remainingMs() > 0;
  }

  recordShare(): void {
    this.shares += 1;
  }

  recordRequests(count: number): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.requests += Math.trunc(count);
  }
}

export interface SelectionEpisode {
  code: string;
  ext?: string;
  bytes?: number;
  width?: number;
  height?: number;
  videoBitrate?: number;
  source?: string;
  originByField: Record<string, EvidenceOrigin>;
  /** Derived quality evidence (qmeta) from the real file name / metadata — internal
   *  comparison only, never borrowed from the candidate title. */
  qualityEncoded?: string;
}

export interface SelectionEvidence {
  candidateId: string;
  drive?: string;
  listingStatus: ListingStatus;
  episodes: SelectionEpisode[];
  reasonCodes: string[];
}

const VIDEO_EXTENSIONS = new Set([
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
]);

function baseName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

function extensionOf(name: string): string | undefined {
  const idx = name.lastIndexOf(".");
  if (idx <= 0) return undefined;
  return name.slice(idx).toLowerCase();
}

function parseNeedSeason(code: string): number | null {
  const m = /^S(\d{1,3})E(\d{1,4})$/i.exec(code.trim());
  return m ? Number(m[1]) : null;
}

/** Episode code a real file name maps to, restricted to the run's need tokens. */
function codeForFileName(name: string, need: readonly string[], needSeasons: readonly number[]): string | null {
  if (need.includes("MOVIE")) return "MOVIE";
  const direct = episodeCodeFromFileName(name);
  if (direct && need.includes(direct)) return direct;
  for (const season of needSeasons) {
    const scoped = seasonEpisodeCodeFromFileName(name, season);
    if (scoped && need.includes(scoped)) return scoped;
  }
  return null;
}

/**
 * Build SelectionEvidence from a read-only share listing. Only target episodes count:
 * folders, non-video files and extras (samples/trailers/subtitles) are ignored; one
 * episode with several files keeps the largest. Missing fields are left absent — never
 * zero-filled, never borrowed from the candidate title.
 */
export function buildSelectionEvidence(input: {
  candidateId: string;
  drive?: string;
  listing: SharePreviewListing | null;
  need: readonly string[];
}): SelectionEvidence {
  const { candidateId, listing, need } = input;
  const base = {
    candidateId,
    ...(input.drive === undefined ? {} : { drive: input.drive }),
  };
  if (!listing || listing.status === "unavailable") {
    return {
      ...base,
      listingStatus: "unavailable",
      episodes: [],
      reasonCodes: ["preview_unavailable", ...(listing?.reason ? [listing.reason] : [])],
    };
  }
  const needSeasons = [...new Set(need.map(parseNeedSeason).filter((s): s is number => s !== null))];
  const byCode = new Map<string, SelectionEpisode>();
  let extrasIgnored = 0;
  for (const file of listing.files) {
    if (file.isFolder) continue;
    const name = file.name || baseName(file.path);
    const ext = extensionOf(name);
    if (!ext || !VIDEO_EXTENSIONS.has(ext)) continue;
    if (isNonEpisodeExtraFileName(name)) {
      extrasIgnored += 1;
      continue;
    }
    const code = codeForFileName(name, need, needSeasons);
    if (!code) continue;
    const quality = buildQualityEvidence({ originalName: name });
    const qualityEncoded = serializeQualityEvidence(quality);
    const source = quality?.source;
    const candidate: SelectionEpisode = {
      code,
      ext,
      ...(typeof file.sizeBytes === "number" && file.sizeBytes > 0 ? { bytes: file.sizeBytes } : {}),
      ...(source ? { source } : {}),
      ...(qualityEncoded ? { qualityEncoded } : {}),
      originByField: {
        code: "filename",
        ext: "filename",
        ...(source ? { source: "filename" as const } : {}),
        ...(typeof file.sizeBytes === "number" && file.sizeBytes > 0 ? { bytes: "metadata" as const } : {}),
      },
    };
    const existing = byCode.get(code);
    if (!existing || (candidate.bytes ?? 0) > (existing.bytes ?? 0)) byCode.set(code, candidate);
  }
  const episodes = [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
  const reasonCodes = [listing.status === "partial" ? "preview_partial" : "preview_complete"];
  if (episodes.length === 0) reasonCodes.push("no_matching_episodes");
  if (extrasIgnored > 0) reasonCodes.push("extras_ignored");
  if (listing.reason) reasonCodes.push(listing.reason);
  return { ...base, listingStatus: listing.status, episodes, reasonCodes };
}

/** Quality evidence (qmeta) of one selected episode, from its real file name / metadata. */
function episodeQualityEncoded(episode: SelectionEpisode): string | null {
  if (episode.qualityEncoded) return episode.qualityEncoded;
  if (episode.width !== undefined || episode.height !== undefined) {
    return serializeQualityEvidence(
      buildQualityEvidence({
        originalName: `${episode.code}${episode.ext ?? ""}`,
        ...(episode.width === undefined ? {} : { width: episode.width }),
        ...(episode.height === undefined ? {} : { height: episode.height }),
      }),
    );
  }
  return null;
}

interface CandidateProfile<T> {
  candidate: T;
  index: number;
  brand: string | undefined;
  driveRank: number;
  /** Title quality hint — ordering only, never proof (and never across drives). */
  hint: number;
  evidence: SelectionEvidence | null;
  episodesByCode: Map<string, SelectionEpisode>;
  coveredCount: number;
  avgBytesPerEpisode: number | null;
  mkvRatio: number | null;
}

function profileOf<T extends RankableCandidate>(
  candidate: T,
  index: number,
  evidence: SelectionEvidence | undefined,
  need: readonly string[],
  driveRank: ReadonlyMap<string, number>,
): CandidateProfile<T> {
  const episodesByCode = new Map<string, SelectionEpisode>();
  for (const ep of evidence?.episodes ?? []) episodesByCode.set(ep.code, ep);
  const covered = need.filter((code) => episodesByCode.has(code));
  const listedBytes = covered
    .map((code) => episodesByCode.get(code)?.bytes)
    .filter((b): b is number => typeof b === "number" && b > 0);
  const avgBytesPerEpisode =
    covered.length > 0 && listedBytes.length === covered.length
      ? Math.round(listedBytes.reduce((a, b) => a + b, 0) / covered.length)
      : null;
  const mkvCount = covered.filter((code) => episodesByCode.get(code)?.ext === ".mkv").length;
  const mkvRatio = covered.length > 0 ? mkvCount / covered.length : null;
  const brand = candidate.drive
    ? normalizeCandidateDriveBrand(candidate.drive)
    : candidate.driveLabel
      ? normalizeCandidateDriveBrand(candidate.driveLabel)
      : undefined;
  return {
    candidate,
    index,
    brand,
    driveRank: brand === undefined ? 9999 : driveRank.get(brand) ?? 9999,
    hint: candidateQualityFromTitle(candidate.title).hint,
    evidence: evidence ?? null,
    episodesByCode,
    coveredCount: covered.length,
    avgBytesPerEpisode,
    mkvRatio,
  };
}

/** Whether `a` PROVABLY beats `b` on quality: every need episode comparable, none
 *  lower, at least one higher. Cross-inferior / unknown / partial coverage → false. */
function provablyBetterQuality<T>(a: CandidateProfile<T>, b: CandidateProfile<T>, need: readonly string[]): boolean {
  let anyBetter = false;
  for (const code of need) {
    const ea = a.episodesByCode.get(code);
    const eb = b.episodesByCode.get(code);
    if (!ea || !eb) return false;
    const qa = episodeQualityEncoded(ea);
    const qb = episodeQualityEncoded(eb);
    if (!qa || !qb) return false;
    const diff = compareReliableQuality(qa, qb);
    if (diff > 0) return false;
    if (diff < 0) anyBetter = true;
  }
  return anyBetter;
}

export interface SelectionEvidenceSummary {
  listingStatus: ListingStatus;
  episodesCovered: number;
  needCount: number;
  mkvRatio?: number;
  avgBytesPerEpisode?: number;
  reasonCodes: string[];
}

/** Compact agent-facing summary of one candidate's listing evidence. */
export function summarizeSelectionEvidence(
  evidence: SelectionEvidence,
  need: readonly string[],
): SelectionEvidenceSummary {
  const byCode = new Map(evidence.episodes.map((e) => [e.code, e]));
  const covered = need.filter((code) => byCode.has(code));
  const bytes = covered
    .map((code) => byCode.get(code)?.bytes)
    .filter((b): b is number => typeof b === "number" && b > 0);
  const mkvCount = covered.filter((code) => byCode.get(code)?.ext === ".mkv").length;
  return {
    listingStatus: evidence.listingStatus,
    episodesCovered: covered.length,
    needCount: need.length,
    ...(covered.length > 0 && bytes.length === covered.length
      ? { avgBytesPerEpisode: Math.round(bytes.reduce((a, b) => a + b, 0) / covered.length) }
      : {}),
    ...(covered.length > 0 ? { mkvRatio: mkvCount / covered.length } : {}),
    reasonCodes: [...evidence.reasonCodes],
  };
}

/** Comparator for two candidates' listing-evidence profiles (CN-01):
 *  1. reachable drive first (when availableDrives is known)
 *  2. coverage desc (unknown coverage = 0 — never counted as covered)
 *  3. PROVABLE quality dominance (every need episode comparable, none lower, ≥1 higher);
 *     equal / undecidable → next keys (never guess)
 *  4. drive_order (123 first) — the primary drive wins ties and unknowns
 *  5. avg bytes per episode (both known; higher first)
 *  6. MKV share of the covered episodes (both known; higher first)
 *  7. original recall order
 */
function compareProfiles<T>(a: CandidateProfile<T>, b: CandidateProfile<T>, need: readonly string[], available?: readonly string[]): number {
  if (available) {
    const reachA = a.brand === undefined || available.includes(a.brand) ? 0 : 1;
    const reachB = b.brand === undefined || available.includes(b.brand) ? 0 : 1;
    if (reachA !== reachB) return reachA - reachB;
  }
  if (a.coveredCount !== b.coveredCount) return b.coveredCount - a.coveredCount;
  if (a.coveredCount > 0 && a.coveredCount === b.coveredCount) {
    if (provablyBetterQuality(a, b, need)) return -1;
    if (provablyBetterQuality(b, a, need)) return 1;
  }
  if (a.driveRank !== b.driveRank) return a.driveRank - b.driveRank;
  if (
    a.avgBytesPerEpisode !== null &&
    b.avgBytesPerEpisode !== null &&
    a.avgBytesPerEpisode !== b.avgBytesPerEpisode
  ) {
    return b.avgBytesPerEpisode - a.avgBytesPerEpisode;
  }
  if (a.mkvRatio !== null && b.mkvRatio !== null && a.mkvRatio !== b.mkvRatio) {
    return b.mkvRatio - a.mkvRatio;
  }
  // Same drive, no usable listing evidence → title hint still orders (legacy behaviour).
  if (a.hint !== b.hint) return b.hint - a.hint;
  return a.index - b.index;
}

export interface EvidenceRankOptions {
  need: readonly string[];
  evidenceByCandidate: ReadonlyMap<string, SelectionEvidence>;
  drivePriority?: readonly string[];
  availableDrives?: readonly string[];
}

/**
 * Order candidates using real listing evidence when available (CN-01). Coverage first;
 * then only PROVABLE quality dominance may move a candidate across drives — equal or
 * undecidable quality keeps drive_order (123) ahead; avg bytes per episode and MKV share
 * only break ties inside the same drive; then the original recall order. Candidates
 * without evidence (not previewed / preview failed) are never dropped — they simply have
 * unknown coverage and no provable quality.
 */
export function rankCandidatesByEvidence<T extends RankableCandidate>(
  candidates: readonly T[],
  options: EvidenceRankOptions,
): T[] {
  const priority = (options.drivePriority ?? DEFAULT_CANDIDATE_DRIVE_PRIORITY).map(
    normalizeCandidateDriveBrand,
  );
  const driveRank = new Map<string, number>();
  priority.forEach((brand, idx) => {
    if (!driveRank.has(brand)) driveRank.set(brand, idx);
  });
  const available = options.availableDrives?.map(normalizeCandidateDriveBrand);
  const profiles = candidates.map((candidate, index) =>
    profileOf(candidate, index, options.evidenceByCandidate.get(candidate.id), options.need, driveRank),
  );
  profiles.sort((a, b) => compareProfiles(a, b, options.need, available));
  return profiles.map((p) => p.candidate);
}
