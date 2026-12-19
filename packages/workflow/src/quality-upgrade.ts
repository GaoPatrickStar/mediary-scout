/**
 * Controlled Quality Upgrade & Background Media Probe Cache (Phase 2).
 *
 * Strictly decoupled from normal gap-filling patrol:
 *  - Normal patrol acquires ONLY episodes missing across all drives.
 *  - Quality upgrades run ONLY with explicit evidence that a higher-quality copy
 *    exists, subject to hard search/transfer/space budgets.
 *  - If a provably higher-quality active copy ALREADY lives on another drive in
 *    the library (e.g. Quark already holds verified 4K while 123 holds 1080p), the
 *    upgrade resolves as `reorder_only` (zero transfers, zero cross-drive copies).
 *  - Existing copies stay protected until the new copy lands and passes quality
 *    verification (`keepExistingUntilVerified: true`).
 *  - Background media metadata probe results are cached by `(storageId, fileId, sizeBytes)`
 *    and NEVER run synchronously on the Virtual Emby playback Range hot path.
 */
import type { EpisodeCopy } from "./domain.js";
import {
  compareReliableQuality,
  reliableQualityTier,
  serializeQualityEvidence,
  type QualityEvidence,
} from "./media-quality.js";

export interface QualityUpgradeBudget {
  maxSearches: number;
  maxTransfers: number;
  /** Target drive must keep at least this many free bytes AFTER the upgrade. */
  minFreeSpaceBytes: number;
  /** Optional ceiling on a single upgrade candidate's size (e.g. protect Quark 2.44 TB). */
  maxCandidateSizeBytes?: number;
}

export interface QualityUpgradeCandidate {
  id: string;
  title: string;
  targetStorageId: string;
  quality: QualityEvidence;
  estimatedSizeBytes?: number | null;
}

export interface QualityUpgradeDriveState {
  storageId: string;
  status: "active" | "frozen";
  freeBytes: number | null;
}

export type QualityUpgradePlan =
  | {
      action: "reorder_only";
      bestExistingStorageId: string;
      reason: string;
    }
  | {
      action: "upgrade";
      candidate: QualityUpgradeCandidate;
      targetStorageId: string;
      keepExistingUntilVerified: true;
      protectedCopyKeys: string[];
      reason: string;
    }
  | {
      action: "skip";
      reason:
        | "no_existing_copy"
        | "existing_quality_unknown"
        | "no_higher_quality_evidence"
        | "budget_exceeded"
        | "insufficient_space"
        | "candidate_too_large"
        | "target_drive_unavailable";
    };

export function evaluateQualityUpgradePlan(input: {
  existingCopies: readonly EpisodeCopy[];
  drives: readonly QualityUpgradeDriveState[];
  driveOrder: readonly string[];
  candidates: readonly QualityUpgradeCandidate[];
  budget: QualityUpgradeBudget;
  transfersUsed?: number;
}): QualityUpgradePlan {
  const drivesById = new Map(input.drives.map((d) => [d.storageId, d]));
  const activeCopies = input.existingCopies.filter((c) => {
    if (c.fileStatus === "missing_on_drive") return false;
    const drive = drivesById.get(c.storageId);
    return drive?.status === "active";
  });

  if (activeCopies.length === 0) {
    return { action: "skip", reason: "no_existing_copy" };
  }

  // Find the current best active copy already in the library.
  const orderRank = new Map(input.driveOrder.map((id, idx) => [id, idx]));
  const sortedActive = [...activeCopies].sort((a, b) => {
    const qDiff = compareReliableQuality(a.quality, b.quality);
    if (qDiff !== 0) return qDiff;
    return (orderRank.get(a.storageId) ?? 9999) - (orderRank.get(b.storageId) ?? 9999);
  });
  const bestExisting = sortedActive[0]!;
  const preferredDriveCopy = [...activeCopies].sort(
    (a, b) => (orderRank.get(a.storageId) ?? 9999) - (orderRank.get(b.storageId) ?? 9999),
  )[0]!;

  // If another drive ALREADY holds a provably higher-quality active copy than the
  // default-order drive, Virtual Emby's quality-first sorter already promotes it —
  // no transfer is needed unless an external candidate beats even THAT best copy.
  const libraryAlreadyHasUpgrade =
    bestExisting.storageId !== preferredDriveCopy.storageId &&
    compareReliableQuality(bestExisting.quality, preferredDriveCopy.quality) < 0;

  const bestExistingTier = reliableQualityTier(bestExisting.quality);
  if (!bestExistingTier) {
    return { action: "skip", reason: "existing_quality_unknown" };
  }

  // Filter external candidates strictly to those with RELIABLE evidence proving
  // higher quality than the best existing copy already in the library.
  const eligible = input.candidates
    .map((cand) => ({ cand, encoded: serializeQualityEvidence(cand.quality) }))
    .filter(({ encoded }) => {
      if (!reliableQualityTier(encoded)) return false;
      return compareReliableQuality(encoded, bestExisting.quality) < 0;
    })
    .sort((a, b) => {
      const qDiff = compareReliableQuality(a.encoded, b.encoded);
      if (qDiff !== 0) return qDiff;
      return (
        (orderRank.get(a.cand.targetStorageId) ?? 9999) -
        (orderRank.get(b.cand.targetStorageId) ?? 9999)
      );
    });

  if (eligible.length === 0) {
    if (libraryAlreadyHasUpgrade) {
      return {
        action: "reorder_only",
        bestExistingStorageId: bestExisting.storageId,
        reason: "higher_quality_copy_already_in_library",
      };
    }
    return { action: "skip", reason: "no_higher_quality_evidence" };
  }

  const transfersUsed = input.transfersUsed ?? 0;
  if (transfersUsed >= input.budget.maxTransfers || input.budget.maxTransfers <= 0) {
    return { action: "skip", reason: "budget_exceeded" };
  }

  let lastRejectReason: "candidate_too_large" | "insufficient_space" | "target_drive_unavailable" =
    "target_drive_unavailable";

  for (const { cand } of eligible) {
    const targetDrive = drivesById.get(cand.targetStorageId);
    if (!targetDrive || targetDrive.status !== "active") {
      lastRejectReason = "target_drive_unavailable";
      continue;
    }
    const size = cand.estimatedSizeBytes ?? 0;
    if (
      input.budget.maxCandidateSizeBytes !== undefined &&
      size > 0 &&
      size > input.budget.maxCandidateSizeBytes
    ) {
      lastRejectReason = "candidate_too_large";
      continue;
    }
    if (
      targetDrive.freeBytes !== null &&
      targetDrive.freeBytes - Math.max(0, size) < input.budget.minFreeSpaceBytes
    ) {
      lastRejectReason = "insufficient_space";
      continue;
    }
    return {
      action: "upgrade",
      candidate: cand,
      targetStorageId: cand.targetStorageId,
      keepExistingUntilVerified: true,
      protectedCopyKeys: activeCopies.map((c) => `${c.storageId}::${c.trackedSeasonId}::${c.episodeCode}`),
      reason: "evidence_backed_quality_upgrade",
    };
  }

  return { action: "skip", reason: lastRejectReason };
}

export interface QualityUpgradeVerification {
  verified: boolean;
  allowRemoveOldCopy: boolean;
  reason: string;
}

/** Verify a newly landed upgrade copy before permitting removal of the old copy. */
export function verifyQualityUpgradeResult(input: {
  existingQuality: string | null | undefined;
  newQuality: string | null | undefined;
  newFileIds: readonly string[];
}): QualityUpgradeVerification {
  const validIds = input.newFileIds.filter((id) => Boolean(id && id.trim()));
  if (validIds.length === 0) {
    return { verified: false, allowRemoveOldCopy: false, reason: "no_verified_new_files" };
  }
  if (!reliableQualityTier(input.newQuality)) {
    return { verified: false, allowRemoveOldCopy: false, reason: "new_quality_unverified" };
  }
  if (reliableQualityTier(input.existingQuality)) {
    if (compareReliableQuality(input.newQuality, input.existingQuality) >= 0) {
      return { verified: false, allowRemoveOldCopy: false, reason: "not_higher_than_existing" };
    }
  }
  return { verified: true, allowRemoveOldCopy: true, reason: "verified_higher_quality" };
}

export interface QualityProbeCacheEntry {
  evidence: QualityEvidence;
  probedAtIso: string;
}

/**
 * Bounded cache for asynchronous background media-header probes, keyed by
 * `(storageId, fileId, sizeBytes)` so re-probing unchanged files is avoided and
 * playback Range requests never touch remote media headers.
 */
export class QualityProbeCache {
  private readonly entries = new Map<string, QualityProbeCacheEntry>();
  private readonly maxEntries: number;

  constructor(options?: { maxEntries?: number }) {
    this.maxEntries = Math.max(16, options?.maxEntries ?? 4096);
  }

  static keyOf(input: { storageId: string; fileId: string; sizeBytes?: number | null }): string {
    const size = typeof input.sizeBytes === "number" && Number.isFinite(input.sizeBytes) ? Math.trunc(input.sizeBytes) : 0;
    return `${input.storageId}::${input.fileId}::${size}`;
  }

  get(input: { storageId: string; fileId: string; sizeBytes?: number | null }): QualityProbeCacheEntry | null {
    const key = QualityProbeCache.keyOf(input);
    const hit = this.entries.get(key);
    if (!hit) return null;
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(
    input: { storageId: string; fileId: string; sizeBytes?: number | null },
    evidence: QualityEvidence,
    probedAtIso: string = new Date().toISOString(),
  ): void {
    const key = QualityProbeCache.keyOf(input);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { evidence, probedAtIso });
  }

  invalidateFile(storageId: string, fileId: string): void {
    const prefix = `${storageId}::${fileId}::`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
