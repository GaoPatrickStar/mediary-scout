import { describe, expect, it } from "vitest";
import {
  executeSeasonDriveReturn,
  type DriveReturnPorts,
} from "../src/acquisition-v2/drive-return-executor.js";
import {
  planSeasonDriveReturn,
  type ReturnItem,
  type SeasonReturnPlan,
} from "../src/acquisition-v2/drive-return.js";

const NOW = "2026-12-19T10:00:00.000Z";
const A = "storage-123";
const B = "storage-quark";
const q4k = "qmeta:{\"resolution\":\"2160p\",\"confidence\":\"filename\"}";
const q1080 = "qmeta:{\"resolution\":\"1080p\",\"confidence\":\"filename\"}";

interface Harness {
  ports: DriveReturnPorts;
  calls: string[];
  recycled: string[];
  checkpoints: ReturnItem[];
  transfers: number;
}

function harness(overrides: Partial<DriveReturnPorts> = {}): Harness {
  const calls: string[] = [];
  const recycled: string[] = [];
  const checkpoints: ReturnItem[] = [];
  let transfers = 0;
  const ports: DriveReturnPorts = {
    findStagedFile: async ({ item }) => {
      calls.push(`findStaged:${item.episodeCode}`);
      return { fileId: `a${item.episodeCode.slice(-3)}`, quality: q1080 };
    },
    transferOnPrimary: async ({ item }) => {
      transfers += 1;
      calls.push(`transfer:${item.episodeCode}`);
      return { ok: true, fileIds: [`a${item.episodeCode.slice(-3)}`], quality: q1080 };
    },
    landToSeason: async ({ item, fileId }) => {
      calls.push(`land:${item.episodeCode}:${fileId}`);
      return { moved: true, toFileId: fileId };
    },
    persistPrimaryCopy: async ({ item, toFileId }) => {
      calls.push(`persist:${item.episodeCode}:${toFileId}`);
      return { persisted: true };
    },
    verifyPlayable: async ({ item }) => {
      calls.push(`verify:${item.episodeCode}`);
      return { playable: true };
    },
    recycleSecondary: async ({ item, fromFileId }) => {
      calls.push(`recycle:${item.episodeCode}:${fromFileId}`);
      recycled.push(fromFileId);
      return { recycled: true };
    },
    reconcile: async ({ item }) => {
      calls.push(`reconcile:${item.episodeCode}`);
      return { reconciled: true };
    },
    saveCheckpoint: async (item) => {
      checkpoints.push(item);
    },
    now: () => NOW,
    recycleEnabled: true,
    ...overrides,
  };
  return {
    ports,
    calls,
    recycled,
    checkpoints,
    get transfers() {
      return transfers;
    },
  };
}

function planFor(codes: string[], staged = true): SeasonReturnPlan {
  return planSeasonDriveReturn({
    accountId: "acc",
    seasonId: "season-1",
    primaryStorageId: A,
    now: NOW,
    provenance: codes.map((episodeCode) => ({
      seasonId: "season-1",
      episodeCode,
      fromStorageId: B,
      originRunId: "run-backfill",
    })),
    copies: codes.map((code) => ({
      episodeCode: code,
      storageId: B,
      fileIds: [`b${code.slice(-3)}`],
      quality: q1080,
    })),
    ...(staged
      ? {
          stagedPrimaryFiles: codes.map((code) => ({
            episodeCode: code,
            fileId: `a${code.slice(-3)}`,
            quality: q1080,
          })),
        }
      : {
          primaryCandidates: [
            { candidateId: "cand-a", storageId: A, covers: codes, quality: q1080, available: true },
          ],
        }),
  });
}

describe("CN-02 — return executor (凡人修仙传 simulation)", () => {
  it("必验: 205/206 are landed, persisted, playable-verified, then their EXACT secondary files recycled, in order", async () => {
    const h = harness();
    const result = await executeSeasonDriveReturn(planFor(["S01E205", "S01E206"]), h.ports);
    expect(result.items.map((i) => [i.episodeCode, i.phase])).toEqual([
      ["S01E205", "done"],
      ["S01E206", "done"],
    ]);
    expect(h.recycled).toEqual(["b205", "b206"]);
    // Order per episode: stage → land → persist → verify → recycle → reconcile.
    expect(h.calls.filter((c) => c.includes("S01E205"))).toEqual([
      "land:S01E205:a205",
      "persist:S01E205:a205",
      "verify:S01E205",
      "recycle:S01E205:b205",
      "reconcile:S01E205",
    ]);
    // A checkpoint is written at every phase transition.
    expect(h.checkpoints.length).toBeGreaterThanOrEqual(12);
    expect(h.transfers).toBe(0);
  });

  it("必验: playback failure keeps the secondary copy (no recycle call) and does not affect the other episode", async () => {
    const h = harness({
      verifyPlayable: async ({ item }) => {
        h.calls.push(`verify:${item.episodeCode}`);
        return item.episodeCode === "S01E206"
          ? { playable: false, reason: "stream_unreadable" }
          : { playable: true };
      },
    });
    const result = await executeSeasonDriveReturn(planFor(["S01E205", "S01E206"]), h.ports);
    const byCode = new Map(result.items.map((i) => [i.episodeCode, i]));
    expect(byCode.get("S01E205")!.phase).toBe("done");
    expect(byCode.get("S01E206")).toMatchObject({ phase: "kept_secondary", reason: "stream_unreadable" });
    expect(h.recycled).toEqual(["b205"]);
  });

  it("必验: recycle switch OFF → nothing is recycled, both stay on the secondary drive", async () => {
    const h = harness({ recycleEnabled: false });
    const result = await executeSeasonDriveReturn(planFor(["S01E205", "S01E206"]), h.ports);
    expect(result.items.map((i) => i.phase)).toEqual(["kept_secondary", "kept_secondary"]);
    expect(result.items.map((i) => i.reason)).toEqual(["recycle_disabled", "recycle_disabled"]);
    expect(h.recycled).toEqual([]);
    expect(h.calls.some((c) => c.startsWith("recycle:"))).toBe(false);
  });

  it("必验: recycle failure (permission changed / timeout) → kept_secondary, no blind retry", async () => {
    const h = harness({
      recycleSecondary: async ({ item }) => {
        h.calls.push(`recycle:${item.episodeCode}`);
        return { recycled: false, reason: "permission_denied" };
      },
    });
    const result = await executeSeasonDriveReturn(planFor(["S01E205"]), h.ports);
    expect(result.items[0]).toMatchObject({ phase: "kept_secondary", reason: "permission_denied" });
    expect(h.calls.filter((c) => c.startsWith("recycle:"))).toHaveLength(1);
  });

  it("必验: crash re-entry resumes from the checkpoint phase without re-transferring or re-landing", async () => {
    const h = harness();
    const checkpoint: ReturnItem = {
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
      accountId: "acc",
      seasonId: "season-1",
      primaryStorageId: A,
      now: NOW,
      provenance: [{ seasonId: "season-1", episodeCode: "S01E205", fromStorageId: B, originRunId: "run-backfill" }],
      copies: [{ episodeCode: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 }],
      stagedPrimaryFiles: [{ episodeCode: "S01E205", fileId: "a205", quality: q1080 }],
      existingItems: [checkpoint],
    });
    const result = await executeSeasonDriveReturn(plan, h.ports);
    expect(result.items[0]!.phase).toBe("done");
    expect(h.calls).toEqual([
      "verify:S01E205",
      "recycle:S01E205:b205",
      "reconcile:S01E205",
    ]);
  });

  it("必验: a duplicate run over finished items does nothing (idempotent)", async () => {
    const h = harness();
    const finished: ReturnItem[] = [
      {
        accountId: "acc",
        seasonId: "season-1",
        episodeCode: "S01E205",
        originRunId: "run-backfill",
        fromStorageId: B,
        fromFileIds: ["b205"],
        toStorageId: A,
        toFileIds: ["a205"],
        phase: "done",
        reason: "staged_pack_reused",
        updatedAt: NOW,
      },
    ];
    const plan = planSeasonDriveReturn({
      accountId: "acc",
      seasonId: "season-1",
      primaryStorageId: A,
      now: NOW,
      provenance: [{ seasonId: "season-1", episodeCode: "S01E205", fromStorageId: B, originRunId: "run-backfill" }],
      copies: [{ episodeCode: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 }],
      stagedPrimaryFiles: [{ episodeCode: "S01E205", fileId: "a205", quality: q1080 }],
      existingItems: finished,
    });
    const result = await executeSeasonDriveReturn(plan, h.ports);
    expect(result.items[0]!.phase).toBe("done");
    expect(h.calls).toEqual([]);
    expect(h.recycled).toEqual([]);
  });

  it("P2-B: one shared primary transfer returns BOTH episodes covered by the same candidate", async () => {
    let transfersSeen = 0;
    const h = harness({
      transferOnPrimary: async ({ item }) => {
        transfersSeen += 1;
        h.calls.push(`transfer:${item.episodeCode}`);
        // A pack transfer lands one file per episode.
        return { ok: true, fileIds: ["a205", "a206"], quality: q1080 };
      },
    });
    const result = await executeSeasonDriveReturn(planFor(["S01E205", "S01E206"], false), h.ports);
    expect(result.items.map((i) => [i.episodeCode, i.phase])).toEqual([
      ["S01E205", "done"],
      ["S01E206", "done"],
    ]);
    // ONE primary-native transfer for the shared candidate (budget is per transfer).
    expect(transfersSeen).toBe(1);
    expect(h.recycled).toEqual(["b205", "b206"]);
    expect(h.calls.filter((c) => c.startsWith("land:"))).toEqual([
      "land:S01E205:a205",
      "land:S01E206:a206",
    ]);
  });

  it("budget: two DIFFERENT candidates in one season → only the first is transferred, the second stays on B", async () => {
    const h = harness({ findStagedFile: async () => null });
    const plan = planSeasonDriveReturn({
      accountId: "acc",
      seasonId: "season-1",
      primaryStorageId: A,
      now: NOW,
      provenance: [
        { seasonId: "season-1", episodeCode: "S01E205", fromStorageId: B, originRunId: "run-backfill" },
        { seasonId: "season-1", episodeCode: "S01E206", fromStorageId: B, originRunId: "run-backfill" },
      ],
      copies: [
        { episodeCode: "S01E205", storageId: B, fileIds: ["b205"], quality: q1080 },
        { episodeCode: "S01E206", storageId: B, fileIds: ["b206"], quality: q1080 },
      ],
      primaryCandidates: [
        { candidateId: "cand-a", storageId: A, covers: ["S01E205"], quality: q1080, available: true },
        { candidateId: "cand-b", storageId: A, covers: ["S01E206"], quality: q1080, available: true },
      ],
    });
    const result = await executeSeasonDriveReturn(plan, h.ports);
    const byCode = new Map(result.items.map((i) => [i.episodeCode, i]));
    expect(byCode.get("S01E205")!.phase).toBe("done");
    expect(byCode.get("S01E206")).toMatchObject({ phase: "kept_secondary", reason: "budget_exhausted" });
    expect(h.transfers).toBe(1);
    expect(h.recycled).toEqual(["b205"]);
  });

  it("a throwing port is isolated: the episode closes as kept_secondary, nothing is recycled for it", async () => {
    const h = harness({
      verifyPlayable: async ({ item }) => {
        if (item.episodeCode === "S01E206") throw new Error("probe timeout");
        return { playable: true };
      },
    });
    const result = await executeSeasonDriveReturn(planFor(["S01E205", "S01E206"]), h.ports);
    const byCode = new Map(result.items.map((i) => [i.episodeCode, i]));
    expect(byCode.get("S01E205")!.phase).toBe("done");
    expect(byCode.get("S01E206")).toMatchObject({ phase: "kept_secondary", reason: "error:probe timeout" });
    expect(h.recycled).toEqual(["b205"]);
  });
});
