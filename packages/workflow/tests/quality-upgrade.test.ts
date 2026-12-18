import { describe, expect, it } from "vitest";
import {
  QualityProbeCache,
  buildQualityEvidence,
  evaluateQualityUpgradePlan,
  serializeQualityEvidence,
  verifyQualityUpgradeResult,
  type EpisodeCopy,
} from "../src/index.js";

const GB = 1024 ** 3;
const TB = 1024 ** 4;

function makeCopy(storageId: string, quality: string | null, fileId = "f1"): EpisodeCopy {
  return {
    trackedSeasonId: "ts_1",
    episodeCode: "S01E01",
    storageId,
    fileIds: [fileId],
    sizeBytes: 2 * GB,
    quality,
    runId: "run_1",
    recordedAt: "2026-12-18T00:00:00.000Z",
    fileStatus: "present",
  };
}

describe("quality-upgrade — controlled decoupled upgrade & probe cache", () => {
  const q1080 = serializeQualityEvidence(buildQualityEvidence({ originalName: "Show.S01E01.1080p.WEB-DL.mkv" }));
  const q4k = buildQualityEvidence({ width: 3840, height: 1632, originalName: "Show.S01E01.2160p.WEB-DL.HDR10.mkv" })!;
  const q4kEncoded = serializeQualityEvidence(q4k);
  const q4kRemux = buildQualityEvidence({ originalName: "Show.S01E01.2160p.REMUX.HDR10.mkv" })!;

  const drives = [
    { storageId: "cs_123", status: "active" as const, freeBytes: 47 * TB },
    { storageId: "cs_quark", status: "active" as const, freeBytes: 2.4 * TB },
  ];

  it("returns reorder_only with zero transfers when a higher-quality copy ALREADY exists on another drive", () => {
    const plan = evaluateQualityUpgradePlan({
      existingCopies: [makeCopy("cs_123", q1080, "f123"), makeCopy("cs_quark", q4kEncoded, "fqk")],
      drives,
      driveOrder: ["cs_123", "cs_quark"],
      candidates: [],
      budget: { maxSearches: 2, maxTransfers: 1, minFreeSpaceBytes: 200 * GB },
    });
    expect(plan).toEqual({
      action: "reorder_only",
      bestExistingStorageId: "cs_quark",
      reason: "higher_quality_copy_already_in_library",
    });
  });

  it("authorizes an evidence-backed upgrade while protecting existing copies until verified", () => {
    const plan = evaluateQualityUpgradePlan({
      existingCopies: [makeCopy("cs_123", q1080, "f123")],
      drives,
      driveOrder: ["cs_123", "cs_quark"],
      candidates: [
        {
          id: "cand_qk_4k",
          title: "Show S01E01 2160p WEB-DL HDR10",
          targetStorageId: "cs_quark",
          quality: q4k,
          estimatedSizeBytes: 5 * GB,
        },
      ],
      budget: { maxSearches: 2, maxTransfers: 1, minFreeSpaceBytes: 200 * GB, maxCandidateSizeBytes: 20 * GB },
    });
    expect(plan.action).toBe("upgrade");
    if (plan.action === "upgrade") {
      expect(plan.targetStorageId).toBe("cs_quark");
      expect(plan.keepExistingUntilVerified).toBe(true);
      expect(plan.protectedCopyKeys).toEqual(["cs_123::ts_1::S01E01"]);
    }
  });

  it("skips upgrades when budget, space, size ceiling, or quality evidence gates fail", () => {
    // Unknown existing quality -> skip (never guess)
    expect(
      evaluateQualityUpgradePlan({
        existingCopies: [makeCopy("cs_123", null)],
        drives,
        driveOrder: ["cs_123", "cs_quark"],
        candidates: [{ id: "c1", title: "4K", targetStorageId: "cs_quark", quality: q4k }],
        budget: { maxSearches: 2, maxTransfers: 1, minFreeSpaceBytes: 100 * GB },
      }),
    ).toEqual({ action: "skip", reason: "existing_quality_unknown" });

    // Oversized REMUX rejected by Quark size cap
    expect(
      evaluateQualityUpgradePlan({
        existingCopies: [makeCopy("cs_123", q4kEncoded)],
        drives,
        driveOrder: ["cs_123", "cs_quark"],
        candidates: [
          {
            id: "c_remux",
            title: "Show REMUX",
            targetStorageId: "cs_quark",
            quality: q4kRemux,
            estimatedSizeBytes: 80 * GB,
          },
        ],
        budget: { maxSearches: 2, maxTransfers: 1, minFreeSpaceBytes: 100 * GB, maxCandidateSizeBytes: 25 * GB },
      }),
    ).toEqual({ action: "skip", reason: "candidate_too_large" });

    // Transfer budget exhausted
    expect(
      evaluateQualityUpgradePlan({
        existingCopies: [makeCopy("cs_123", q1080)],
        drives,
        driveOrder: ["cs_123", "cs_quark"],
        candidates: [{ id: "c1", title: "4K", targetStorageId: "cs_quark", quality: q4k }],
        budget: { maxSearches: 2, maxTransfers: 1, minFreeSpaceBytes: 100 * GB },
        transfersUsed: 1,
      }),
    ).toEqual({ action: "skip", reason: "budget_exceeded" });
  });

  it("verifies newly landed upgrade copy before permitting old copy removal", () => {
    expect(
      verifyQualityUpgradeResult({
        existingQuality: q1080,
        newQuality: q4kEncoded,
        newFileIds: ["new_fid"],
      }),
    ).toEqual({ verified: true, allowRemoveOldCopy: true, reason: "verified_higher_quality" });

    // Unverified or equal quality MUST keep old copy intact
    expect(
      verifyQualityUpgradeResult({
        existingQuality: q1080,
        newQuality: q1080,
        newFileIds: ["new_fid"],
      }),
    ).toEqual({ verified: false, allowRemoveOldCopy: false, reason: "not_higher_than_existing" });

    expect(
      verifyQualityUpgradeResult({
        existingQuality: q1080,
        newQuality: null,
        newFileIds: ["new_fid"],
      }),
    ).toEqual({ verified: false, allowRemoveOldCopy: false, reason: "new_quality_unverified" });
  });

  it("caches background media probe evidence by (storageId, fileId, sizeBytes) with LRU eviction", () => {
    const cache = new QualityProbeCache({ maxEntries: 16 });
    cache.set({ storageId: "cs_quark", fileId: "f1", sizeBytes: 4_000_000_000 }, q4k, "2026-12-18T00:00:00.000Z");
    expect(cache.get({ storageId: "cs_quark", fileId: "f1", sizeBytes: 4_000_000_000 })?.evidence.resolution).toBe(
      "2160p",
    );
    // Changed sizeBytes misses cache (file replaced)
    expect(cache.get({ storageId: "cs_quark", fileId: "f1", sizeBytes: 5_000_000_000 })).toBeNull();
    cache.invalidateFile("cs_quark", "f1");
    expect(cache.get({ storageId: "cs_quark", fileId: "f1", sizeBytes: 4_000_000_000 })).toBeNull();
  });
});
