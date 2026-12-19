import { describe, expect, it } from "vitest";
import {
  MAX_EXTRA_PRIMARY_TRANSFERS_PER_SEASON,
  advanceReturnItem,
  collectExistingReturnItems,
  provenancePrimaryStorageId,
  backfillAuditEventsForCopies,
  canRecycleReturnItem,
  collectBackfillProvenance,
  planSeasonDriveReturn,
  primaryQualityAllowsReturn,
  type ReturnItem,
} from "../src/acquisition-v2/drive-return.js";

const NOW = "2026-12-19T10:00:00.000Z";
const A = "storage-123";
const B = "storage-quark";

const q4k = "qmeta:{\"resolution\":\"2160p\",\"confidence\":\"filename\"}";
const q1080 = "qmeta:{\"resolution\":\"1080p\",\"confidence\":\"filename\"}";
const q720 = "qmeta:{\"resolution\":\"720p\",\"confidence\":\"filename\"}";

function provenanceFor(codes: string[], from = B) {
  return codes.map((episodeCode) => ({
    seasonId: "season-1",
    episodeCode,
    fromStorageId: from,
    originRunId: "run-backfill",
  }));
}

function copiesFor(entries: Array<{ code: string; storageId: string; fileIds: string[]; quality?: string | null }>) {
  return entries.map((e) => ({
    episodeCode: e.code,
    storageId: e.storageId,
    fileIds: e.fileIds,
    quality: e.quality === undefined ? q1080 : e.quality,
  }));
}

describe("CN-02 — backfill provenance", () => {
  it("P2-A: the provenance primary drive is drive_order[0], never the drive that claimed the row", () => {
    // Patrol row claimed by the secondary drive (most episodes) — primary is still 123.
    expect(
      provenancePrimaryStorageId({
        drives: [{ storageId: A }, { storageId: B }],
        connectedStorageId: B,
        touchedFirstStorageId: B,
      }),
    ).toBe(A);
    // No drive order known → fall back to connectedStorageId, then the touched drive.
    expect(provenancePrimaryStorageId({ connectedStorageId: B, touchedFirstStorageId: B })).toBe(B);
    expect(provenancePrimaryStorageId({ touchedFirstStorageId: B })).toBe(B);
    expect(provenancePrimaryStorageId({})).toBeNull();
  });

  it("records drive_backfill events ONLY for copies landed on a non-primary drive", () => {
    const events = backfillAuditEventsForCopies({
      accountId: "acc",
      seasonId: "season-1",
      primaryStorageId: A,
      runId: "run-1",
      copies: [
        { episodeCode: "S01E205", storageId: B, fileIds: ["b205"] },
        { episodeCode: "S01E207", storageId: A, fileIds: ["a207"] },
      ],
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "drive_backfill",
      data: {
        accountId: "acc",
        seasonId: "season-1",
        episodeCode: "S01E205",
        fromStorageId: B,
        primaryStorageId: A,
        runId: "run-1",
      },
    });
    // No primary known → nothing to prove.
    expect(
      backfillAuditEventsForCopies({
        accountId: "acc",
        seasonId: "season-1",
        primaryStorageId: null,
        runId: "run-1",
        copies: [{ episodeCode: "S01E205", storageId: B, fileIds: ["b205"] }],
      }),
    ).toEqual([]);
  });

  it("collects provenance only from explicit events (old runs without proof are skipped)", () => {
    const provenance = collectBackfillProvenance([
      { id: "run-old", auditEvents: [{ type: "other_event", message: "x" }] },
      {
        id: "run-backfill",
        auditEvents: [
          {
            type: "drive_backfill",
            message: "m",
            data: { seasonId: "season-1", episodeCode: "S01E205", fromStorageId: B, runId: "run-backfill" },
          },
        ],
      },
    ]);
    expect(provenance).toEqual([
      { seasonId: "season-1", episodeCode: "S01E205", fromStorageId: B, originRunId: "run-backfill" },
    ]);
  });
});

describe("CN-02 — season return planner (凡人修仙传 scenario)", () => {
  const base = {
    accountId: "acc",
    seasonId: "season-1",
    primaryStorageId: A,
    now: NOW,
  };

  it("必验: A 1–204 + B 205–206, patrol A 205–207 → 205/206 return from A's staged pack, 207 is a normal new episode", () => {
    const plan = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205", "S01E206"]),
      copies: copiesFor([
        { code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 },
        { code: "S01E206", storageId: B, fileIds: ["b206"], quality: q1080 },
      ]),
      stagedPrimaryFiles: [
        { episodeCode: "S01E205", fileId: "a205", quality: q1080 },
        { episodeCode: "S01E206", fileId: "a206", quality: q1080 },
        { episodeCode: "S01E207", fileId: "a207", quality: q1080 },
      ],
    });
    expect(plan.items.map((i) => [i.episodeCode, i.phase, i.fromStorageId, i.toStorageId])).toEqual([
      ["S01E205", "stage", B, A],
      ["S01E206", "stage", B, A],
    ]);
    expect(plan.items[0]!.fromFileIds).toEqual(["b205"]);
    expect(plan.extraTransfersUsed).toBe(0);
  });

  it("必验: only 205 is qualified (206 quality unknown) → 206 stays on B", () => {
    const plan = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205", "S01E206"]),
      copies: copiesFor([
        { code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 },
        { code: "S01E206", storageId: B, fileIds: ["b206"], quality: q1080 },
      ]),
      stagedPrimaryFiles: [
        { episodeCode: "S01E205", fileId: "a205", quality: q1080 },
        { episodeCode: "S01E206", fileId: "a206", quality: null },
      ],
    });
    const byCode = new Map(plan.items.map((i) => [i.episodeCode, i]));
    expect(byCode.get("S01E205")!.phase).toBe("stage");
    expect(byCode.get("S01E206")).toMatchObject({ phase: "kept_secondary", reason: "quality_unknown" });
  });

  it("必验: no A source → stays on B, zero transfers", () => {
    const plan = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E206"]),
      copies: copiesFor([{ code: "S01E206", storageId: B, fileIds: ["b206"], quality: q1080 }]),
      stagedPrimaryFiles: [],
      primaryCandidates: [],
    });
    expect(plan.items[0]).toMatchObject({ phase: "kept_secondary", reason: "no_primary_source" });
    expect(plan.extraTransfersUsed).toBe(0);
  });

  it("必验: lower quality on A → stays on B; unknown quality on either side → stays on B", () => {
    const low = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205"]),
      copies: copiesFor([{ code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 }]),
      stagedPrimaryFiles: [{ episodeCode: "S01E205", fileId: "a205", quality: q720 }],
    });
    expect(low.items[0]).toMatchObject({ phase: "kept_secondary", reason: "lower_quality" });

    const unknownSecondary = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205"]),
      copies: copiesFor([{ code: "S01E205", storageId: B, fileIds: ["b205"], quality: null }]),
      stagedPrimaryFiles: [{ episodeCode: "S01E205", fileId: "a205", quality: q4k }],
    });
    expect(unknownSecondary.items[0]).toMatchObject({ phase: "kept_secondary", reason: "quality_unknown" });

    expect(primaryQualityAllowsReturn(q4k, q1080).allowed).toBe(true);
    expect(primaryQualityAllowsReturn(q1080, q1080).allowed).toBe(true);
    expect(primaryQualityAllowsReturn(q720, q1080).allowed).toBe(false);
  });

  it("必验: wrong episode only (staged file for 207, need 206) → stays on B", () => {
    const plan = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E206"]),
      copies: copiesFor([{ code: "S01E206", storageId: B, fileIds: ["b206"], quality: q1080 }]),
      stagedPrimaryFiles: [{ episodeCode: "S01E207", fileId: "a207", quality: q1080 }],
    });
    expect(plan.items[0]).toMatchObject({ phase: "kept_secondary", reason: "no_primary_source" });
  });

  it("P2-B: budget is per TRANSFER — one candidate covering 205+206 returns BOTH on a single transfer", () => {
    const shared = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205", "S01E206"]),
      copies: copiesFor([
        { code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 },
        { code: "S01E206", storageId: B, fileIds: ["b206"], quality: q1080 },
      ]),
      stagedPrimaryFiles: [],
      primaryCandidates: [
        { candidateId: "cand-a", storageId: A, covers: ["S01E205", "S01E206", "S01E207"], quality: q1080, available: true },
      ],
    });
    expect(MAX_EXTRA_PRIMARY_TRANSFERS_PER_SEASON).toBe(1);
    expect(shared.items.map((i) => [i.episodeCode, i.phase, i.primaryCandidateId])).toEqual([
      ["S01E205", "transfer", "cand-a"],
      ["S01E206", "transfer", "cand-a"],
    ]);
    expect(shared.extraTransfersUsed).toBe(1);
  });

  it("必验: budget — at most ONE extra primary transfer per season (two DIFFERENT candidates)", () => {
    const first = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205", "S01E206"]),
      copies: copiesFor([
        { code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 },
        { code: "S01E206", storageId: B, fileIds: ["b206"], quality: q1080 },
      ]),
      stagedPrimaryFiles: [],
      primaryCandidates: [
        { candidateId: "cand-a", storageId: A, covers: ["S01E205"], quality: q1080, available: true },
        { candidateId: "cand-b", storageId: A, covers: ["S01E206"], quality: q1080, available: true },
      ],
    });
    expect(MAX_EXTRA_PRIMARY_TRANSFERS_PER_SEASON).toBe(1);
    expect(first.items[0]!.phase).toBe("transfer");
    expect(first.items[1]).toMatchObject({ phase: "kept_secondary", reason: "budget_exhausted" });
    expect(first.extraTransfersUsed).toBe(1);

    const exhausted = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205"]),
      copies: copiesFor([{ code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 }]),
      primaryCandidates: [
        { candidateId: "cand-a", storageId: A, covers: ["S01E205"], quality: q1080, available: true },
      ],
      extraTransfersUsed: 1,
    });
    expect(exhausted.items[0]).toMatchObject({ phase: "kept_secondary", reason: "budget_exhausted" });
  });

  it("skips episodes without provenance, protected episodes, replace-in-progress and non-secondary-only copies", () => {
    const plan = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205", "S01E206", "S01E208", "S01E209"]),
      copies: copiesFor([
        { code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 },
        { code: "S01E206", storageId: B, fileIds: ["b206"], quality: q1080 },
        { code: "S01E208", storageId: B, fileIds: ["b208"], quality: q1080 },
        { code: "S01E209", storageId: B, fileIds: ["b209"], quality: q1080 },
        { code: "S01E209", storageId: A, fileIds: ["a209"], quality: q1080 },
      ]),
      stagedPrimaryFiles: [
        { episodeCode: "S01E205", fileId: "a205", quality: q1080 },
        { episodeCode: "S01E206", fileId: "a206", quality: q1080 },
        { episodeCode: "S01E208", fileId: "a208", quality: q1080 },
      ],
      protectedEpisodes: ["S01E206"],
    });
    const byCode = new Map(plan.items.map((i) => [i.episodeCode, i]));
    expect(byCode.get("S01E205")!.phase).toBe("stage");
    expect(byCode.get("S01E205")!.toFileIds).toEqual(["a205"]);
    // Protected / already-on-primary episodes are skipped entirely (no ReturnItem is created).
    expect(byCode.has("S01E206")).toBe(false);
    expect(byCode.has("S01E209")).toBe(false);
    expect(plan.skipped).toContainEqual({ episodeCode: "S01E206", reason: "protected_episode" });
    expect(plan.skipped).toContainEqual({ episodeCode: "S01E209", reason: "already_on_primary" });

    const replace = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205"]),
      copies: copiesFor([{ code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 }]),
      stagedPrimaryFiles: [{ episodeCode: "S01E205", fileId: "a205", quality: q1080 }],
      replaceInProgress: true,
    });
    expect(replace.items).toEqual([]);
    expect(replace.skipped).toContainEqual({ episodeCode: "S01E205", reason: "replace_in_progress" });
  });

  it("restart / duplicate run: an existing checkpoint item keeps its phase and is never re-planned", () => {
    const existing: ReturnItem = {
      accountId: "acc",
      seasonId: "season-1",
      episodeCode: "S01E205",
      originRunId: "run-backfill",
      fromStorageId: B,
      fromFileIds: ["b205"],
      toStorageId: A,
      toFileIds: ["a205"],
      phase: "verify_playable",
      reason: "staged_pack_reused",
      updatedAt: NOW,
    };
    const plan = planSeasonDriveReturn({
      ...base,
      provenance: provenanceFor(["S01E205"]),
      copies: copiesFor([{ code: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 }]),
      stagedPrimaryFiles: [{ episodeCode: "S01E205", fileId: "a205", quality: q1080 }],
      existingItems: [existing],
    });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toEqual(existing);
    expect(plan.extraTransfersUsed).toBe(0);
  });
});

describe("CN-02 — P2-5 checkpoint restore", () => {
  it("keeps mid-flight phases and `done`, but drops `kept_secondary` so the next patrol re-plans it", () => {
    const resultEvent = (episodeCode: string, phase: string) => ({
      type: "drive_return_result",
      message: "checkpoint",
      data: {
        seasonId: "season-1",
        accountId: "acc",
        episodeCode,
        originRunId: "run-backfill",
        fromStorageId: B,
        fromFileIds: [`b${episodeCode.slice(-3)}`],
        toStorageId: A,
        toFileIds: [],
        phase,
        reason: "test",
        updatedAt: NOW,
      },
    });
    const items = collectExistingReturnItems(
      [
        {
          id: "run-1",
          auditEvents: [
            resultEvent("S01E205", "kept_secondary"),
            resultEvent("S01E206", "land"),
            resultEvent("S01E207", "done"),
            resultEvent("S01E208", "recycle"),
          ],
        },
      ],
      "season-1",
    );
    expect(items.map((i) => [i.episodeCode, i.phase])).toEqual([
      ["S01E206", "land"],
      ["S01E207", "done"],
      ["S01E208", "recycle"],
    ]);
  });
});

describe("CN-02 — phase state machine and recycle gate", () => {
  const item: ReturnItem = {
    accountId: "acc",
    seasonId: "season-1",
    episodeCode: "S01E205",
    originRunId: "run-backfill",
    fromStorageId: B,
    fromFileIds: ["b205"],
    toStorageId: A,
    toFileIds: [],
    phase: "stage",
    reason: "staged_pack_reused",
    updatedAt: NOW,
  };

  it("walks stage → land → persist → verify_playable → recycle → reconcile → done", () => {
    let cur = advanceReturnItem(item, { type: "staged", fileIds: ["a205"] }, NOW);
    expect(cur.phase).toBe("land");
    cur = advanceReturnItem(cur, { type: "landed", toFileIds: ["a205"] }, NOW);
    expect(cur.phase).toBe("persist");
    cur = advanceReturnItem(cur, { type: "persisted", toFileIds: ["a205"] }, NOW);
    expect(cur.phase).toBe("verify_playable");
    cur = advanceReturnItem(cur, { type: "playable_verified" }, NOW);
    expect(cur.phase).toBe("recycle");
    cur = advanceReturnItem(cur, { type: "recycled" }, NOW);
    expect(cur.phase).toBe("reconcile");
    cur = advanceReturnItem(cur, { type: "reconciled" }, NOW);
    expect(cur.phase).toBe("done");
  });

  it("rejects illegal transitions instead of advancing silently", () => {
    expect(() => advanceReturnItem(item, { type: "recycled" }, NOW)).toThrow(/RETURN_INVALID_TRANSITION/);
    expect(() => advanceReturnItem(item, { type: "playable_verified" }, NOW)).toThrow(/RETURN_INVALID_TRANSITION/);
    const done = { ...item, phase: "done" as const };
    expect(() => advanceReturnItem(done, { type: "staged", fileIds: ["x"] }, NOW)).toThrow(/RETURN_ITEM_CLOSED/);
  });

  it("playback failure / recycle failure close the item as kept_secondary (never recycled)", () => {
    expect(advanceReturnItem({ ...item, phase: "verify_playable" }, { type: "playable_failed", reason: "not_playable" }, NOW)).toMatchObject({
      phase: "kept_secondary",
      reason: "not_playable",
    });
    expect(advanceReturnItem({ ...item, phase: "recycle" }, { type: "recycle_failed", reason: "timeout" }, NOW)).toMatchObject({
      phase: "kept_secondary",
      reason: "timeout",
    });
  });

  it("recycle gate: OFF by default, requires persisted + playable-verified primary copy and exact ids", () => {
    const ready: ReturnItem = { ...item, phase: "recycle", toFileIds: ["a205"] };
    expect(canRecycleReturnItem(ready, { recycleEnabled: false, primaryPersisted: true, playableVerified: true })).toEqual({
      allowed: false,
      reason: "recycle_disabled",
    });
    expect(canRecycleReturnItem(ready, { recycleEnabled: true, primaryPersisted: false, playableVerified: true })).toEqual({
      allowed: false,
      reason: "primary_not_persisted",
    });
    expect(canRecycleReturnItem(ready, { recycleEnabled: true, primaryPersisted: true, playableVerified: false })).toEqual({
      allowed: false,
      reason: "not_playable_verified",
    });
    expect(canRecycleReturnItem({ ...ready, phase: "verify_playable" }, { recycleEnabled: true, primaryPersisted: true, playableVerified: true })).toEqual({
      allowed: false,
      reason: "not_verified_yet",
    });
    expect(canRecycleReturnItem({ ...ready, fromFileIds: [] }, { recycleEnabled: true, primaryPersisted: true, playableVerified: true })).toEqual({
      allowed: false,
      reason: "no_secondary_file_ids",
    });
    expect(canRecycleReturnItem(ready, { recycleEnabled: true, primaryPersisted: true, playableVerified: true })).toEqual({
      allowed: true,
      reason: "ok",
    });
  });
});
