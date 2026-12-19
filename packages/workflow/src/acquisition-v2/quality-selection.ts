/**
 * First-intake quality-first candidate selection (design v0.1, B1–B3 review fixes).
 *
 * Pure, IO-free helpers used by the Acquisition V2 sandbox so the FIRST intake of a
 * title ranks its recalled candidates by evidence instead of leaving the choice to the
 * model reading titles:
 *
 *  - `candidateQualityFromTitle` — the candidate's release title is a WEAK HINT only
 *    (`title` confidence): it can order candidates, it can NEVER prove quality, never
 *    block a mark and never authorize deleting a copy. `confirmed` is always false here.
 *  - `landedQualityFromFileNames` — real landed file names are the only proof
 *    (`filename` confidence + a known resolution → `confirmed`).
 *  - `candidateCoverage` / `candidateCoversCode` — season-aware, conservative coverage:
 *    proof requires a whole-pack marker or explicit episode numbers that match the need
 *    and do not name another season. Unknown coverage never counts as proof.
 *  - `rankCandidates` — deterministic ordering: coverage → title quality hint →
 *    drive_order (123 first) → coverage cost → original recall order.
 *  - `findPendingQualityUpgrade` — a higher-quality copy that ALREADY LANDED this run
 *    (real file names, still in staging) that provably beats the copy in the library.
 */

import {
  compareReliableQuality,
  formatQualityBadge,
  parseQualityFromText,
  reliableQualityTier,
  serializeQualityEvidence,
  type QualityEvidence,
  type QualityResolution,
} from "../media-quality.js";

/** Default drive brand order for candidate ranking (123 优先, then direct-302 brands,
 *  then proxy brands, magnets last). Unknown brands rank after these. */
export const DEFAULT_CANDIDATE_DRIVE_PRIORITY: readonly string[] = [
  "123",
  "115",
  "guangya",
  "tianyi",
  "quark",
  "uc",
  "magnet",
];

/** A title that is nothing but a bare quality/label token is not even a hint. */
const BARE_QUALITY_TAG =
  /^(?:4k|2160p|1080p|1080i|720p|uhd|hdr|hdr10|dv|remux|web-?dl|webrip|bluray|bdrip|蓝光|原盘|高清|超清|标清|中字|国语|双语)$/i;

/** A title carrying a whole-pack marker covers the whole need (coverage proof). */
const PACK_MARKER =
  /全集|全\s*(?:\d+|[一二三四五六七八九十]+)\s*(?:集|话|期|季)|合集|complete|season\s*\d+\s*complete|全\s*季/i;

/** Normalize a drive brand / provider key to the candidate `drive` brand vocabulary. */
export function normalizeCandidateDriveBrand(brand: string): string {
  const lower = brand.trim().toLowerCase();
  if (lower === "pan123" || lower === "123") return "123";
  if (lower === "pan115" || lower === "115") return "115";
  if (lower === "guangya" || lower === "光鸭") return "guangya";
  if (lower === "tianyi" || lower === "天翼") return "tianyi";
  if (lower === "quark" || lower === "夸克") return "quark";
  if (lower === "uc") return "uc";
  if (lower === "magnet" || lower === "磁力") return "magnet";
  return lower;
}

const DRIVE_LABEL_TO_BRAND: Readonly<Record<string, string>> = {
  夸克: "quark",
  磁力: "magnet",
  光鸭: "guangya",
  天翼: "tianyi",
  UC: "uc",
  115: "115",
  123: "123",
};

export interface CandidateQualityView {
  /** `qmeta:{...}` encoded evidence (title-derived = `title` confidence, landed file
   *  names = `filename`), or null when nothing was parsed. */
  encoded: string | null;
  /** Human-readable badge (e.g. `4K HDR10 WEB-DL`), or null. */
  label: string | null;
  /** True ONLY for real landed-file evidence that is reliable enough (filename/verified
   *  confidence + known resolution) to prove quality. A title is NEVER confirmed. */
  confirmed: boolean;
  /** Ordering-only soft score from the quality words (0 = no hint). NEVER proof. */
  hint: number;
}

const UNKNOWN_QUALITY: CandidateQualityView = { encoded: null, label: null, confirmed: false, hint: 0 };

const RESOLUTION_HINT: Record<QualityResolution, number> = {
  "2160p": 400,
  "1080p": 300,
  "720p": 200,
  sd: 100,
};

/** Soft ordering score for a parsed quality claim (title or file name). */
function qualityHint(evidence: QualityEvidence): number {
  if (!evidence.resolution) return 0;
  let score = RESOLUTION_HINT[evidence.resolution];
  if (evidence.source === "remux") score += 4;
  else if (evidence.source === "bluray") score += 3;
  else if (evidence.source === "cam") score -= 60;
  if (evidence.hdr === "dv_only") score -= 20;
  else if (evidence.hdr) score += 2;
  return Math.max(0, score);
}

/**
 * Quality HINT from a candidate release title (B1). Parsed at `title` confidence: it
 * orders candidates, it never proves quality (`confirmed` is always false).
 */
export function candidateQualityFromTitle(title: string | null | undefined): CandidateQualityView {
  const raw = (title ?? "").trim();
  if (!raw || BARE_QUALITY_TAG.test(raw)) return { ...UNKNOWN_QUALITY };
  const evidence: QualityEvidence | null = parseQualityFromText(raw, "title");
  if (!evidence) return { ...UNKNOWN_QUALITY };
  const encoded = serializeQualityEvidence(evidence);
  if (!encoded) return { ...UNKNOWN_QUALITY };
  return {
    encoded,
    label: formatQualityBadge(encoded),
    confirmed: false,
    hint: qualityHint(evidence),
  };
}

/**
 * Quality EVIDENCE from real landed file names (B2). This is the ONLY source of
 * `confirmed` quality: `filename` confidence and a known resolution. Unknown stays
 * unknown — never guessed.
 */
export function landedQualityFromFileNames(
  names: readonly (string | null | undefined)[],
): CandidateQualityView {
  let best: CandidateQualityView = { ...UNKNOWN_QUALITY };
  for (const name of names) {
    const raw = (name ?? "").trim();
    if (!raw || BARE_QUALITY_TAG.test(raw)) continue;
    const evidence = parseQualityFromText(raw, "filename");
    if (!evidence) continue;
    const encoded = serializeQualityEvidence(evidence);
    if (!encoded || reliableQualityTier(encoded) === null) continue;
    const view: CandidateQualityView = {
      encoded,
      label: formatQualityBadge(encoded),
      confirmed: true,
      hint: qualityHint(evidence),
    };
    if (!best.encoded || compareReliableQuality(view.encoded, best.encoded) < 0) best = view;
  }
  return best;
}

export interface CandidateCoverageSignal {
  /** Number of need tokens this candidate credibly covers. Unknown coverage gets
   *  `need.length` for ORDERING only (never as proof); a season mismatch gets 0. */
  breadth: number;
  kind: "pack" | "episodes" | "unknown" | "mismatch";
}

interface ParsedEpisodeRef {
  season: number | null;
  episode: number;
}

/** Parse a need token (`S01E05`) into its season/episode numbers (season always known). */
function parseNeedCode(code: string): { season: number; episode: number } | null {
  const m = /^S(\d{1,3})E(\d{1,4})$/i.exec(code.trim());
  if (!m) return null;
  return { season: Number(m[1]), episode: Number(m[2]) };
}

const CN_DIGITS: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

/** "二" → 2, "十二" → 12, "12" → 12; null when it is not a season number. */
function parseSeasonNumberToken(token: string): number | null {
  const trimmed = token.trim();
  if (/^\d{1,3}$/.test(trimmed)) return Number(trimmed);
  if (trimmed.length === 1) return CN_DIGITS[trimmed] ?? null;
  if (trimmed.startsWith("十")) {
    const rest = trimmed.slice(1);
    if (!rest) return 10;
    const unit = CN_DIGITS[rest];
    return unit === undefined ? null : 10 + unit;
  }
  if (trimmed.endsWith("十")) {
    const tens = CN_DIGITS[trimmed.slice(0, -1)];
    return tens === undefined ? null : tens * 10;
  }
  const m = /^(.)十(.)$/.exec(trimmed);
  if (m) {
    const tens = CN_DIGITS[m[1]!];
    const unit = CN_DIGITS[m[2]!];
    if (tens !== undefined && unit !== undefined) return tens * 10 + unit;
  }
  return null;
}

/** Seasons a title explicitly names (第2季 / 第二季 / Season 2 / S02 without an episode). */
function explicitSeasonNumbers(title: string): number[] {
  const seasons = new Set<number>();
  for (const m of title.matchAll(/第\s*(\d{1,3}|[一二三四五六七八九十]{1,3})\s*季/g)) {
    const n = parseSeasonNumberToken(m[1]!);
    if (n !== null) seasons.add(n);
  }
  for (const m of title.matchAll(/season\s*(\d{1,3})/gi)) {
    const n = parseSeasonNumberToken(m[1]!);
    if (n !== null) seasons.add(n);
  }
  for (const m of title.matchAll(/(?:^|[^A-Za-z0-9])S(\d{1,2})(?![0-9])(?![Ee]\d)/g)) {
    const n = parseSeasonNumberToken(m[1]!);
    if (n !== null) seasons.add(n);
  }
  return [...seasons];
}

/** Explicit episode numbers named in a release title (SxxEyy, ranges, 第N集). */
function explicitEpisodeRefs(title: string): ParsedEpisodeRef[] {
  const refs: ParsedEpisodeRef[] = [];
  const push = (season: number | null, from: number, to: number) => {
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from) return;
    const upper = Math.min(to, from + 500);
    for (let ep = from; ep <= upper; ep += 1) refs.push({ season, episode: ep });
  };

  // S01E01, S01E01-E12, S01E01-12, S01E01~E12
  for (const m of title.matchAll(/S(\d{1,3})\s*E(\d{1,4})(?:\s*[-~至到]\s*E?(\d{1,4}))?/gi)) {
    const season = Number(m[1]);
    const start = Number(m[2]);
    const end = m[3] === undefined ? start : Number(m[3]);
    push(season, start, end);
  }
  // 第5集 / 第 5 话 / 第5期 (season-less; matches any season of the need)
  for (const m of title.matchAll(/第\s*(\d{1,4})\s*[集话期]/g)) {
    const ep = Number(m[1]);
    push(null, ep, ep);
  }
  // 1-12集 / 01~12话
  for (const m of title.matchAll(/(\d{1,4})\s*[-~至到]\s*(\d{1,4})\s*[集话]/g)) {
    push(null, Number(m[1]), Number(m[2]));
  }
  return refs;
}

/**
 * STRICT coverage proof (B3): true only when the title positively proves it covers the
 * code — a whole-pack marker, or explicit episode numbers matching it — and never when
 * the title names a different season. Unknown coverage returns false: it must not block
 * a mark, authorize a delete, or let a wrong-season candidate look like a match.
 */
export function candidateCoversCode(
  title: string | null | undefined,
  code: string,
  need: readonly string[] = [],
): boolean {
  const raw = (title ?? "").trim();
  if (!raw) return false;
  if (code === "MOVIE" || need.includes("MOVIE")) return true;
  const wanted = parseNeedCode(code);
  if (!wanted) return false;
  const seasons = explicitSeasonNumbers(raw);
  const refs = explicitEpisodeRefs(raw);
  if (seasons.length > 0 && !seasons.includes(wanted.season)) return false;
  if (PACK_MARKER.test(raw)) return true;
  if (refs.length === 0) return false;
  return refs.some(
    (ref) => ref.episode === wanted.episode && (ref.season === null || ref.season === wanted.season),
  );
}

/** Coverage breadth of a candidate title against the run's need (ordering signal). */
export function candidateCoverage(
  title: string | null | undefined,
  need: readonly string[],
): CandidateCoverageSignal {
  if (need.length === 0) return { breadth: 0, kind: "unknown" };
  const raw = (title ?? "").trim();
  if (need.includes("MOVIE")) return { breadth: need.length, kind: "pack" };
  if (!raw) return { breadth: 0, kind: "unknown" };
  const seasons = explicitSeasonNumbers(raw);
  const needSeasons = need
    .map((code) => parseNeedCode(code)?.season)
    .filter((s): s is number => s !== undefined);
  if (seasons.length > 0 && needSeasons.length > 0 && !seasons.some((s) => needSeasons.includes(s))) {
    return { breadth: 0, kind: "mismatch" };
  }
  if (PACK_MARKER.test(raw)) return { breadth: need.length, kind: "pack" };
  const refs = explicitEpisodeRefs(raw);
  if (refs.length === 0) return { breadth: need.length, kind: "unknown" };
  let matched = 0;
  for (const code of need) {
    if (candidateCoversCode(raw, code, need)) matched += 1;
  }
  return { breadth: matched, kind: "episodes" };
}

export interface RankableCandidate {
  id: string;
  title: string;
  drive?: string;
  driveLabel?: string;
  sizeBytes?: number;
}

export interface CandidateRankOptions {
  /** The run's need tokens (episode codes or ["MOVIE"]). */
  need?: readonly string[];
  /** Ordered drive brands (default: DEFAULT_CANDIDATE_DRIVE_PRIORITY). */
  drivePriority?: readonly string[];
  /** Drive brands reachable by this run's storage. Absent = every brand reachable. */
  availableDrives?: readonly string[];
}

function driveBrandOf(candidate: RankableCandidate): string | undefined {
  if (candidate.drive) return normalizeCandidateDriveBrand(candidate.drive);
  if (candidate.driveLabel) {
    const trimmed = candidate.driveLabel.trim();
    return DRIVE_LABEL_TO_BRAND[trimmed] ?? normalizeCandidateDriveBrand(trimmed);
  }
  return undefined;
}

/**
 * Deterministic first-intake candidate ordering:
 *   1. reachable drive (when availableDrives is known)
 *   2. coverage breadth (descending) — coverage always wins
 *   3. title quality HINT (descending; 4K before 1080p; unknown hint last)
 *   4. drive_order (123 first) — equal/unknown hints land here
 *   5. coverage cost (smaller known size first)
 *   6. original recall order
 * Stable; never drops a candidate.
 */
export function rankCandidates<T extends RankableCandidate>(
  candidates: readonly T[],
  options: CandidateRankOptions = {},
): T[] {
  const need = options.need ?? [];
  const priority = (options.drivePriority ?? DEFAULT_CANDIDATE_DRIVE_PRIORITY).map(
    normalizeCandidateDriveBrand,
  );
  const available = options.availableDrives?.map(normalizeCandidateDriveBrand);
  const driveRank = new Map<string, number>();
  priority.forEach((brand, idx) => {
    if (!driveRank.has(brand)) driveRank.set(brand, idx);
  });

  const rows = candidates.map((candidate, index) => ({
    candidate,
    index,
    hint: candidateQualityFromTitle(candidate.title).hint,
    coverage: candidateCoverage(candidate.title, need),
    drive: driveBrandOf(candidate),
  }));

  rows.sort((a, b) => {
    if (available) {
      const reachA = a.drive === undefined || available.includes(a.drive) ? 0 : 1;
      const reachB = b.drive === undefined || available.includes(b.drive) ? 0 : 1;
      if (reachA !== reachB) return reachA - reachB;
    }
    if (a.coverage.breadth !== b.coverage.breadth) return b.coverage.breadth - a.coverage.breadth;
    if (a.hint !== b.hint) return b.hint - a.hint;
    const rankA = a.drive === undefined ? 9999 : driveRank.get(a.drive) ?? 9999;
    const rankB = b.drive === undefined ? 9999 : driveRank.get(b.drive) ?? 9999;
    if (rankA !== rankB) return rankA - rankB;
    const sizeA = a.candidate.sizeBytes ?? 0;
    const sizeB = b.candidate.sizeBytes ?? 0;
    if (sizeA > 0 && sizeB > 0 && sizeA !== sizeB) return sizeA - sizeB;
    return a.index - b.index;
  });

  return rows.map((row) => row.candidate);
}

export interface PendingUpgradeCandidate {
  id: string;
  title: string;
}

export interface VerifiedUpgradeCopy<T extends PendingUpgradeCandidate> {
  candidate: T;
  /** Quality proven by the candidate's REAL landed file names (staging, this run). */
  quality: CandidateQualityView;
}

export interface PendingQualityUpgrade<T extends PendingUpgradeCandidate> {
  candidate: T;
  quality: CandidateQualityView;
  landed: CandidateQualityView;
}

/**
 * A higher-quality copy that ALREADY LANDED this run (real file names, still in
 * staging) and provably beats the copy in the library for one episode.
 *
 * Only verified copies are considered — a title claim can never block a mark (B1).
 * The copy must cover the WHOLE need (P1: a partial pack must not force a mixed-quality
 * season) and prove it covers the code with explicit episode numbers / a pack marker
 * (B3: unknown coverage never blocks). Returns null when the landed copy's quality is
 * unknown (nothing is provably higher).
 */
export function findPendingQualityUpgrade<T extends PendingUpgradeCandidate>(input: {
  verifiedCandidates: readonly VerifiedUpgradeCopy<T>[];
  code: string;
  need: readonly string[];
  landed: CandidateQualityView;
}): PendingQualityUpgrade<T> | null {
  if (!input.landed.confirmed || !input.landed.encoded) return null;
  let best: PendingQualityUpgrade<T> | null = null;
  for (const entry of input.verifiedCandidates) {
    if (!entry.quality.confirmed || !entry.quality.encoded) continue;
    if (!candidateCoversCode(entry.candidate.title, input.code, input.need)) continue;
    if (!input.need.every((token) => candidateCoversCode(entry.candidate.title, token, input.need))) {
      continue;
    }
    if (compareReliableQuality(entry.quality.encoded, input.landed.encoded) >= 0) continue;
    if (
      best === null ||
      !best.quality.encoded ||
      compareReliableQuality(entry.quality.encoded, best.quality.encoded) < 0
    ) {
      best = { candidate: entry.candidate, quality: entry.quality, landed: input.landed };
    }
  }
  return best;
}
