import { describe, expect, it } from "vitest";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import {
  driveReturnRecycleEnabled,
  findSeasonDirectoryOnDrive,
  rangeProbePlayable,
  runSeasonDriveReturnWiring,
} from "../src/acquisition-v2/drive-return-wiring.js";
import {
  DRIVE_BACKFILL_AUDIT_TYPE,
  driveBackfillAuditEvent,
} from "../src/acquisition-v2/drive-return.js";
import type { AcquisitionDriveContext, StorageExecutor } from "../src/ports.js";
import type { MediaTitle, ResourceSnapshot, TrackedSeason, VerifiedFile } from "../src/domain.js";

const A = "storage-123";
const B = "storage-quark";
const SEASON_ID = "season-1";
const A_SEASON_DIR = "A_season_dir";
const B_SEASON_DIR = "B_season_dir";
const q4k = "qmeta:{\"resolution\":\"2160p\",\"confidence\":\"filename\"}";
const q1080 = "qmeta:{\"resolution\":\"1080p\",\"confidence\":\"filename\"}";
const q720 = "qmeta:{\"resolution\":\"720p\",\"confidence\":\"filename\"}";

const title: MediaTitle = {
  id: "title-1",
  tmdbId: 1,
  type: "tv",
  title: "凡人修仙传",
  originalTitle: "凡人修仙传",
  aliases: [],
  year: 2020,
};

const season: TrackedSeason = {
  id: SEASON_ID,
  mediaTitleId: title.id,
  seasonNumber: 1,
  status: "active",
  qualityPreference: "high",
  storageDirectoryId: A_SEASON_DIR,
  totalEpisodes: 210,
  latestAiredEpisode: 207,
  latestAiredSource: "metadata",
};

interface FakeExec extends StorageExecutor {
  transferCalls: number;
  movedCalls: Array<{ fileIds: string[]; targetDirectoryId: string }>;
  deletedCalls: Array<{ directoryId: string; fileIds: string[] }>;
}

function makeExecutor(options: {
  stagingFiles: VerifiedFile[];
  seasonFiles?: VerifiedFile[];
  deleteFiles?: string[];
}): FakeExec {
  const stagingDir = "staging-dir";
  const seasonFiles = new Map((options.seasonFiles ?? []).map((f) => [f.id, f]));
  const stagingFiles = new Map(options.stagingFiles.map((f) => [f.id, f]));
  const exec = {
    transferCalls: 0,
    movedCalls: [] as Array<{ fileIds: string[]; targetDirectoryId: string }>,
    deletedCalls: [] as Array<{ directoryId: string; fileIds: string[] }>,
    async createDirectory() {
      return stagingDir;
    },
    async listVideoFiles(directoryId: string) {
      if (directoryId === stagingDir) return [...stagingFiles.values()];
      if (directoryId === A_SEASON_DIR || directoryId === B_SEASON_DIR) return [...seasonFiles.values()];
      return [];
    },
    async listUnparsedVideoFiles() {
      return [];
    },
    async renameFile() {},
    async transfer() {
      exec.transferCalls += 1;
      return { id: "t1", workflowRunId: "run", candidateId: "cand", status: "succeeded", materializedFileIds: [] };
    },
    async flattenDirectory() {
      return { moved: [], removed: [] };
    },
    async deleteFiles(input: { directoryId: string; fileIds: string[] }) {
      exec.deletedCalls.push(input);
      const deleted = input.fileIds.filter((id) => (options.deleteFiles ?? input.fileIds).includes(id));
      for (const id of deleted) seasonFiles.delete(id);
      return { deleted };
    },
    async removeDirectory() {
      return { removed: true };
    },
    async listTree() {
      return [];
    },
    async listSubdirectories() {
      return [];
    },
    async listChildDirectories() {
      return [];
    },
    async moveFiles(input: { fileIds: string[]; targetDirectoryId: string }) {
      exec.movedCalls.push(input);
      const moved: string[] = [];
      for (const id of input.fileIds) {
        const file = stagingFiles.get(id);
        if (!file) continue;
        stagingFiles.delete(id);
        seasonFiles.set(id, file);
        moved.push(id);
      }
      return { moved };
    },
    async getDownloadUrl() {
      return { url: "https://example.invalid/file", expiresAt: "2099-01-01T00:00:00.000Z" };
    },
  };
  return exec as unknown as FakeExec;
}

function driveCtx(storageId: string, provider: string, storage: StorageExecutor): AcquisitionDriveContext {
  return {
    storageId,
    provider,
    label: storageId,
    storage,
    parents: { tv: "tv", anime: "anime", movies: "movies" },
    space: null,
  };
}

function snapshotWithCandidate(candidateTitle: string): ResourceSnapshot {
  return {
    id: "snap-1",
    provider: "pansou",
    keyword: "凡人修仙传",
    createdAt: "2026-12-19T09:00:00.000Z",
    candidates: [
      {
        id: "cand-a",
        snapshotId: "snap-1",
        index: 0,
        title: candidateTitle,
        type: "123",
        source: "pansou",
        providerPayload: { url: "https://www.123pan.com/s/abc-def" },
      },
    ],
  };
}

async function seed(options: { backfilled?: string[] } = {}) {
  const repo = new InMemoryWorkflowRepository();
  await repo.saveWorkflowRunSnapshot({
    accountId: "acct",
    connectedStorageId: B,
    title,
    season,
    workflowRun: {
      id: "run-backfill",
      kind: "type3_monitor",
      status: "partial",
      trackedSeasonId: SEASON_ID,
      startedAt: "2026-12-18T00:00:00.000Z",
      finishedAt: "2026-12-18T00:05:00.000Z",
      auditEvents: (options.backfilled ?? ["S01E205", "S01E206"]).map((episodeCode) =>
        driveBackfillAuditEvent({
          accountId: "acct",
          seasonId: SEASON_ID,
          episodeCode,
          fromStorageId: B,
          primaryStorageId: A,
          runId: "run-backfill",
        }),
      ),
    },
    episodes: [],
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  await repo.upsertEpisodeCopies(
    (options.backfilled ?? ["S01E205", "S01E206"]).map((episodeCode) => ({
      trackedSeasonId: SEASON_ID,
      episodeCode,
      storageId: B,
      fileIds: [`b${episodeCode.slice(-3)}`],
      sizeBytes: 1_000,
      quality: q1080,
      runId: "run-backfill",
      recordedAt: "2026-12-18T00:05:00.000Z",
    })),
  );
  return repo;
}

function stagedFiles(quality: "4k" | "720p"): VerifiedFile[] {
  const q = quality === "4k" ? "2160p" : "720p";
  return [
    {
      id: "a205",
      storageDirectoryId: "staging-dir",
      name: `凡人修仙传.S01E205.${q}.WEB-DL.mkv`,
      sizeBytes: 4_000,
      providerFileId: "a205",
    },
    {
      id: "a206",
      storageDirectoryId: "staging-dir",
      name: `凡人修仙传.S01E206.${q}.WEB-DL.mkv`,
      sizeBytes: 4_000,
      providerFileId: "a206",
    },
  ] as VerifiedFile[];
}

describe("CN-02 wiring — read-only by default, executes only with the recycle switch ON", () => {
  it("switch OFF: plans the return and emits a redacted audit event, but performs NO transfer and NO recycle", async () => {
    const repo = await seed();
    const primary = makeExecutor({ stagingFiles: stagedFiles("4k") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    const result = await runSeasonDriveReturnWiring({
      accountId: "acct",
      season,
      runId: "run-patrol",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
    });
    expect(result.plan.items.map((i) => [i.episodeCode, i.phase])).toEqual([
      ["S01E205", "transfer"],
      ["S01E206", "transfer"],
    ]);
    expect(result.auditEvents.map((e) => e.type)).toEqual(["drive_return_plan"]);
    expect(JSON.stringify(result.auditEvents)).not.toContain("123pan");
    expect(primary.transferCalls).toBe(0);
    expect(secondary.deletedCalls).toEqual([]);
  });

  it("switch ON: transfers the primary candidate once, lands/persists/verifies both episodes, then recycles exact secondary ids", async () => {
    const repo = await seed();
    const primary = makeExecutor({ stagingFiles: stagedFiles("4k") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    const result = await runSeasonDriveReturnWiring({
      accountId: "acct",
      season,
      runId: "run-patrol",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
      recycleEnabled: true,
      probePlayable: async () => ({ playable: true }),
      resolveSeasonDirectoryId: (storageId) => (storageId === B ? B_SEASON_DIR : A_SEASON_DIR),
    });
    expect(result.items.map((i) => [i.episodeCode, i.phase])).toEqual([
      ["S01E205", "done"],
      ["S01E206", "done"],
    ]);
    expect(primary.transferCalls).toBe(1);
    expect(secondary.deletedCalls).toEqual([
      { directoryId: B_SEASON_DIR, fileIds: ["b205"] },
      { directoryId: B_SEASON_DIR, fileIds: ["b206"] },
    ]);
    const copies = await repo.listEpisodeCopies(SEASON_ID);
    expect(copies.filter((c) => c.storageId === A).map((c) => c.episodeCode).sort()).toEqual([
      "S01E205",
      "S01E206",
    ]);
    // P2-2: reconcile tombstones the recycled secondary rows (Virtual Emby stops serving them).
    for (const code of ["S01E205", "S01E206"]) {
      const secondaryRow = copies.find((c) => c.storageId === B && c.episodeCode === code);
      expect(secondaryRow?.fileStatus).toBe("missing_on_drive");
    }
  });

  it("switch ON but no playback probe → nothing is recycled (kept on the secondary drive)", async () => {
    const repo = await seed();
    const primary = makeExecutor({ stagingFiles: stagedFiles("4k") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    const result = await runSeasonDriveReturnWiring({
      accountId: "acct",
      season,
      runId: "run-patrol",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
      recycleEnabled: true,
      resolveSeasonDirectoryId: (storageId) => (storageId === B ? B_SEASON_DIR : A_SEASON_DIR),
    });
    expect(result.items.map((i) => i.phase)).toEqual(["kept_secondary", "kept_secondary"]);
    expect(result.items.map((i) => i.reason)).toEqual(["no_playback_probe", "no_playback_probe"]);
    expect(secondary.deletedCalls).toEqual([]);
  });

  it("switch ON but the real landed file is 720p (secondary 1080p) → quality gate keeps the secondary copy", async () => {
    const repo = await seed();
    const primary = makeExecutor({ stagingFiles: stagedFiles("720p") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    const result = await runSeasonDriveReturnWiring({
      accountId: "acct",
      season,
      runId: "run-patrol",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
      recycleEnabled: true,
      probePlayable: async () => ({ playable: true }),
      resolveSeasonDirectoryId: (storageId) => (storageId === B ? B_SEASON_DIR : A_SEASON_DIR),
    });
    expect(result.items.map((i) => [i.phase, i.reason])).toEqual([
      ["kept_secondary", "lower_quality"],
      ["kept_secondary", "lower_quality"],
    ]);
    expect(secondary.deletedCalls).toEqual([]);
  });

  it("no recorded provenance → no plan, no audit event, no drive calls", async () => {
    const repo = await seed({ backfilled: [] });
    const primary = makeExecutor({ stagingFiles: stagedFiles("4k") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    const result = await runSeasonDriveReturnWiring({
      accountId: "acct",
      season,
      runId: "run-patrol",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
      recycleEnabled: true,
    });
    expect(result.plan.items).toEqual([]);
    expect(result.auditEvents).toEqual([]);
    expect(primary.transferCalls).toBe(0);
    expect(secondary.deletedCalls).toEqual([]);
  });

  it("P2-1: recycle switch is runtime-configurable (env) and OFF by default", () => {
    expect(driveReturnRecycleEnabled({})).toBe(false);
    expect(driveReturnRecycleEnabled({ MEDIARY_SCOUT_DRIVE_RETURN_RECYCLE: "0" })).toBe(false);
    expect(driveReturnRecycleEnabled({ MEDIARY_SCOUT_DRIVE_RETURN_RECYCLE: "1" })).toBe(true);
  });

  it("P2-1: rangeProbePlayable accepts 200/206 with bytes and refuses other answers / errors", async () => {
    const ok = await rangeProbePlayable({
      url: "https://example.invalid/v",
      fetchImpl: (async () => new Response(new Uint8Array([1, 2, 3]), { status: 206 })) as unknown as typeof fetch,
    });
    expect(ok.playable).toBe(true);
    const forbidden = await rangeProbePlayable({
      url: "https://example.invalid/v",
      fetchImpl: (async () => new Response("", { status: 403 })) as unknown as typeof fetch,
    });
    expect(forbidden).toEqual({ playable: false, reason: "http_403" });
    const empty = await rangeProbePlayable({
      url: "https://example.invalid/v",
      fetchImpl: (async () => new Response(new Uint8Array([]), { status: 200 })) as unknown as typeof fetch,
    });
    expect(empty).toEqual({ playable: false, reason: "empty_body" });
    const boom = await rangeProbePlayable({
      url: "https://example.invalid/v",
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    });
    expect(boom.playable).toBe(false);
    expect(boom.reason).toContain("probe_error");
  });

  it("P2-1: findSeasonDirectoryOnDrive walks category → show {tmdb-N} → Season NN", async () => {
    const executor = {
      async listChildDirectories(id: string) {
        if (id === "tv") return [{ id: "show-1", name: "凡人修仙传 (2020) {tmdb-1}" }];
        if (id === "show-1") return [{ id: "season-dir", name: "Season 01" }];
        return [];
      },
    } as unknown as StorageExecutor;
    const dir = await findSeasonDirectoryOnDrive({
      executor,
      drive: driveCtx(B, "quark", executor),
      tmdbId: 1,
      seasonNumber: 1,
    });
    expect(dir).toBe("season-dir");
    const missing = await findSeasonDirectoryOnDrive({
      executor,
      drive: driveCtx(B, "quark", executor),
      tmdbId: 999,
      seasonNumber: 1,
    });
    expect(missing).toBeNull();
  });

  it("P2-3: crash re-entry resumes from the persisted checkpoint (no re-transfer, recycle still happens)", async () => {
    const repo = await seed();
    // A previous patrol persisted the checkpoint at phase "recycle" (primary copy already
    // in the library) and then crashed before recycling the secondary file.
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct",
      connectedStorageId: A,
      title,
      season,
      workflowRun: {
        id: "run-prev",
        kind: "type3_monitor",
        status: "partial",
        trackedSeasonId: SEASON_ID,
        startedAt: "2026-12-19T08:00:00.000Z",
        finishedAt: "2026-12-19T08:05:00.000Z",
        auditEvents: [
          {
            type: "drive_return_result",
            message: "checkpoint",
            data: {
              seasonId: SEASON_ID,
              accountId: "acct",
              episodeCode: "S01E205",
              originRunId: "run-backfill",
              fromStorageId: B,
              fromFileIds: ["b205"],
              toStorageId: A,
              toFileIds: ["a205"],
              phase: "recycle",
              reason: "quality_verify_after_transfer",
              updatedAt: "2026-12-19T08:04:00.000Z",
            },
          },
        ],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: SEASON_ID,
        episodeCode: "S01E205",
        storageId: A,
        fileIds: ["a205"],
        sizeBytes: 4_000,
        quality: q4k,
        runId: "run-prev",
        recordedAt: "2026-12-19T08:03:00.000Z",
      },
    ]);
    const primary = makeExecutor({ stagingFiles: stagedFiles("4k") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    let reconciled = 0;
    const result = await runSeasonDriveReturnWiring({
      accountId: "acct",
      season,
      runId: "run-patrol-2",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
      recycleEnabled: true,
      probePlayable: async () => ({ playable: true }),
      resolveSeasonDirectoryId: (storageId) => (storageId === B ? B_SEASON_DIR : A_SEASON_DIR),
      onReconciled: () => {
        reconciled += 1;
      },
    });
    const resumed = result.items.find((i) => i.episodeCode === "S01E205")!;
    expect(resumed.phase).toBe("done");
    // The resumed item is NOT re-transferred / re-landed (only the un-checkpointed 206 is).
    expect(primary.movedCalls.some((m) => m.fileIds.includes("a205"))).toBe(false);
    expect(primary.transferCalls).toBe(1);
    expect(secondary.deletedCalls).toContainEqual({ directoryId: B_SEASON_DIR, fileIds: ["b205"] });
    expect(reconciled).toBeGreaterThanOrEqual(1);
  });

  it("P2-5: a kept_secondary attempt is NOT permanent — the next patrol re-plans it once the primary drive has a source", async () => {
    const repo = await seed({ backfilled: ["S01E205"] });
    const primary = makeExecutor({ stagingFiles: stagedFiles("4k") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    const base = {
      accountId: "acct",
      season,
      runId: "run-patrol-1",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      recycleEnabled: true,
      probePlayable: async () => ({ playable: true }),
      resolveSeasonDirectoryId: (storageId: string) => (storageId === B ? B_SEASON_DIR : A_SEASON_DIR),
    };

    // Run 1: no primary-drive candidate at all → kept_secondary (no source).
    const run1 = await runSeasonDriveReturnWiring({ ...base, resourceSnapshots: [] });
    expect(run1.items.map((i) => [i.episodeCode, i.phase, i.reason])).toEqual([
      ["S01E205", "kept_secondary", "no_primary_source"],
    ]);
    expect(run1.auditEvents.some((e) => e.type === "drive_return_result")).toBe(true);
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct",
      connectedStorageId: A,
      title,
      season,
      workflowRun: {
        id: "run-patrol-1",
        kind: "type3_monitor",
        status: "partial",
        trackedSeasonId: SEASON_ID,
        startedAt: "2026-12-19T10:00:00.000Z",
        finishedAt: "2026-12-19T10:01:00.000Z",
        auditEvents: run1.auditEvents,
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    expect(secondary.deletedCalls).toEqual([]);

    // Run 2: the primary drive now has a pack covering 205 → re-planned, transferred, done.
    const run2 = await runSeasonDriveReturnWiring({
      ...base,
      runId: "run-patrol-2",
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
    });
    expect(run2.items.map((i) => [i.episodeCode, i.phase])).toEqual([["S01E205", "done"]]);
    expect(primary.transferCalls).toBe(1);
    expect(secondary.deletedCalls).toEqual([{ directoryId: B_SEASON_DIR, fileIds: ["b205"] }]);
  });

  it("P2-4: protected episodes are skipped; an unreadable protection list skips the whole season; a replace run plans nothing", async () => {
    const repo = await seed();
    const primary = makeExecutor({ stagingFiles: stagedFiles("4k") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    const base = {
      accountId: "acct",
      season,
      runId: "run-patrol",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
    };
    const protectedOne = await runSeasonDriveReturnWiring({ ...base, protectedEpisodes: ["S01E205"] });
    expect(protectedOne.plan.items.map((i) => i.episodeCode)).toEqual(["S01E206"]);
    expect(protectedOne.plan.skipped).toContainEqual({ episodeCode: "S01E205", reason: "protected_episode" });

    const unknown = await runSeasonDriveReturnWiring({ ...base, protectedEpisodes: "unknown" });
    expect(unknown.plan.items).toEqual([]);
    expect(unknown.auditEvents).toEqual([]);

    const replacing = await runSeasonDriveReturnWiring({ ...base, replaceInProgress: true });
    expect(replacing.plan.items).toEqual([]);
    expect(replacing.plan.skipped).toContainEqual({ episodeCode: "S01E205", reason: "replace_in_progress" });
  });

  it("the audit events carry only redacted identifiers (no share url / credentials)", async () => {
    const repo = await seed();
    const primary = makeExecutor({ stagingFiles: stagedFiles("4k") });
    const secondary = makeExecutor({ stagingFiles: [], seasonFiles: [] });
    const result = await runSeasonDriveReturnWiring({
      accountId: "acct",
      season,
      runId: "run-patrol",
      now: () => "2026-12-19T10:00:00.000Z",
      primaryStorageId: A,
      drives: [driveCtx(A, "pan123", primary), driveCtx(B, "quark", secondary)],
      repository: repo,
      resourceSnapshots: [snapshotWithCandidate("凡人修仙传 全集")],
    });
    const text = JSON.stringify(result.auditEvents);
    expect(text).not.toMatch(/https?:/);
    expect(result.auditEvents[0]!.type).toBe("drive_return_plan");
  });
});
