import { describe, expect, it } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2, type SimResourceCandidate } from "../src/acquisition-v2/fake-provider.js";
import { Storage115Simulator, type PackSpec } from "../src/acquisition-v2/storage-115-simulator.js";

/**
 * First-intake quality-first selection in the sandbox (design v0.1 + B1/B2/B3 fixes):
 *  - the candidate view carries a title quality HINT (never confirmed evidence) and is
 *    ranked deterministically (coverage → hint → drive_order → cost → recall order);
 *  - a title can never block markObtained (B1) and never overrides real file names (B2);
 *  - coverage proof is strict and season-aware (B3);
 *  - a VERIFIED higher-quality copy that already landed this run (real file names, still
 *    in staging) blocks the mark / the old-copy delete until it is moved into the season.
 */

async function makeSandbox(opts: {
  results: Record<string, SimResourceCandidate[]>;
  packs: Record<string, PackSpec>;
  need: string[];
  availableDrives?: string[];
}) {
  const provider = new FakeResourceProviderV2({ results: opts.results });
  const storage = new Storage115Simulator({ packs: opts.packs });
  const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
  const seasonDirId = await storage.createDirectory({ name: "Season 1", parentId: "root" });
  let transfers = 0;
  const originalTransfer = storage.transferCandidate.bind(storage);
  storage.transferCandidate = async (input) => {
    transfers += 1;
    return originalTransfer(input);
  };
  const sandbox = new TaskSandbox({
    provider,
    storage,
    stagingDirectoryId,
    targetSeasonDirectoryIds: { 1: seasonDirId },
    need: opts.need,
    ...(opts.availableDrives === undefined ? {} : { availableDrives: opts.availableDrives }),
  });
  return { sandbox, storage, transfers: () => transfers };
}

async function transferAndMove(
  sandbox: TaskSandbox,
  snapshotId: string,
  candidateId: string,
  filter?: (path: string) => boolean,
) {
  const result = await sandbox.transferCandidate({ snapshotId, candidateId });
  const videos = result.staging.filter(
    (f) => f.isVideo && (filter === undefined || filter(f.path)),
  );
  if (videos.length > 0) {
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: videos.map((f) => f.id) }] });
  }
  return { result, videos };
}

describe("first-intake quality — candidate view (R1/R3/B1)", () => {
  it("A1: the agent view carries a title quality HINT (never confirmed) and ranks 4K hint first", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show 1080p WEB-DL 全集", drive: "123" },
          { id: "plain", title: "Show 全集", drive: "123" },
          { id: "uhd", title: "Show 2160p WEB-DL 全集", drive: "quark" },
        ],
      },
      packs: {},
      need: ["S01E01"],
    });
    const result = await sandbox.searchResources("show");
    const candidates = result.snapshot!.candidates;
    // 4K hint first, then 1080p hint, then no hint.
    expect(candidates.map((c) => c.id)).toEqual(["uhd", "hd", "plain"]);
    const byId = new Map(candidates.map((c) => [c.id, c]));
    // B1: a title is a hint — never confirmed evidence.
    expect(byId.get("uhd")!.qualityConfirmed).toBe(false);
    expect(byId.get("uhd")!.qualityLabel).toBe("4K WEB-DL");
    expect(byId.get("uhd")!.qualityEvidence).toMatch(/^qmeta:\{/);
    expect(byId.get("plain")!.qualityConfirmed).toBe(false);
    expect(byId.get("plain")!.qualityLabel).toBeNull();
    expect(byId.get("plain")!.qualityEvidence).toBeNull();

    await sandbox.primeRawSnapshot("show");
    const doc = sandbox.viewResourceSnapshot().document;
    expect(doc).toContain("Show 2160p WEB-DL 全集 · 画质 4K WEB-DL（标题，未验证）");
    expect(doc).toContain("Show 全集 · 画质未知");
  });
});

describe("first-intake quality — B1 title never blocks, verified copy does", () => {
  it("B1: a 4K candidate that was only RECALLED (never transferred) does not block the mark", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show S01E01 1080p WEB-DL" },
          { id: "uhd", title: "Show S01E01 2160p WEB-DL" },
        ],
      },
      packs: {
        hd: { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] },
        uhd: { files: [{ path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 8_000 }] },
      },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    expect(search.snapshot!.candidates.map((c) => c.id)).toEqual(["uhd", "hd"]);
    await transferAndMove(sandbox, search.snapshot!.id, "hd");
    // Only the title claims 4K — that is a hint, not proof, so the mark goes through.
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
    expect(sandbox.isCoverageMet()).toBe(true);
  });

  it("A3: a VERIFIED higher copy already in staging blocks the mark and the old-copy delete until moved in", async () => {
    const { sandbox, transfers } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show S01E01 1080p WEB-DL" },
          { id: "uhd", title: "Show S01E01 2160p WEB-DL" },
        ],
      },
      packs: {
        hd: { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] },
        uhd: { files: [{ path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 8_000 }] },
      },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    const first = await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "hd" });
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: first.staging.filter((f) => f.isVideo).map((f) => f.id) }],
    });
    const oldVideo = (await sandbox.inspectTargetDir({ season: 1 })).find((f) => f.isVideo)!;

    // The 4K copy lands in staging: its REAL file name proves it is higher.
    const second = await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "uhd" });
    const uhdVideos = second.staging.filter((f) => f.isVideo && f.path.includes("2160p"));
    expect(uhdVideos).toHaveLength(1);
    expect(second.qualityWarning).toBeUndefined();

    await expect(sandbox.markObtained({ codes: ["S01E01"] })).rejects.toThrow(
      /SANDBOX_QUALITY_UPGRADE_PENDING/,
    );
    await expect(
      sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [oldVideo.id] }),
    ).rejects.toThrow(/SANDBOX_QUALITY_OLD_COPY_PROTECTED/);

    // Once the verified copy is really in the season dir, the mark and the delete go through.
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: uhdVideos.map((f) => f.id) }] });
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
    expect(sandbox.isCoverageMet()).toBe(true);
    const deleted = await sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [oldVideo.id] });
    expect(deleted.deleted).toEqual([oldVideo.id]);
    expect(transfers()).toBe(2);
  });

  it("A3: with no higher verified copy, the mark closes the run immediately — no extra transfer call", async () => {
    const { sandbox, transfers } = await makeSandbox({
      results: { show: [{ id: "hd", title: "Show S01E01 1080p WEB-DL" }] },
      packs: { hd: { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] } },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    await transferAndMove(sandbox, search.snapshot!.id, "hd");
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
    expect(sandbox.isCoverageMet()).toBe(true);
    expect(transfers()).toBe(1);
  });
});

describe("first-intake quality — B2 real file names are the only proof", () => {
  it("B2: title says 4K but the real file is 720p → NOT an upgrade, warns, and the 1080p stays the best copy", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show S01E01 1080p WEB-DL" },
          { id: "fake-uhd", title: "Show S01E01 2160p WEB-DL" },
        ],
      },
      packs: {
        hd: { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] },
        // The title claims 2160p; the actual file is 720p.
        "fake-uhd": { files: [{ path: "Show.S01E01.720p.WEB-DL.mkv", sizeBytes: 900 }] },
      },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    await transferAndMove(sandbox, search.snapshot!.id, "hd");

    const second = await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "fake-uhd" });
    expect(second.qualityWarning).toMatch(/2160p|4K/);
    expect(second.qualityWarning).toMatch(/720p/);

    // The real 720p file is NOT higher than the landed 1080p → no pending upgrade, mark passes.
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
  });

  it("B2: title says 4K but the real file is 720p — never blocks on the fake claim, and never blocks deleting it", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show S01E01 1080p WEB-DL" },
          { id: "fake-uhd", title: "Show S01E01 2160p WEB-DL" },
        ],
      },
      packs: {
        hd: { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] },
        "fake-uhd": { files: [{ path: "Show.S01E01.720p.WEB-DL.mkv", sizeBytes: 900 }] },
      },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    await transferAndMove(sandbox, search.snapshot!.id, "hd");
    const second = await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "fake-uhd" });
    const fakeFiles = second.staging.filter((f) => f.isVideo && f.path.includes("720p"));
    expect(fakeFiles).toHaveLength(1);
    // The staged 720p copy is not an upgrade, so deleting it (and the old copy) is allowed.
    const deletedStaged = await sandbox.deleteFiles({ directory: "staging", fileIds: fakeFiles.map((f) => f.id) });
    expect(deletedStaged.deleted).toEqual(fakeFiles.map((f) => f.id));
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
  });
});

describe("first-intake quality — B3 coverage proof is strict and season-aware", () => {
  it("B3: a wrong-season 4K candidate (no episode numbers) neither ranks first nor blocks anything", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "s2-4k", title: "Show 第二季 2160p WEB-DL" },
          { id: "s1-hd", title: "Show 第一季 1080p WEB-DL 全集" },
        ],
      },
      packs: {
        "s2-4k": { files: [{ path: "Show.S02E01.2160p.WEB-DL.mkv", sizeBytes: 8_000 }] },
        "s1-hd": { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] },
      },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    expect(search.snapshot!.candidates.map((c) => c.id)).toEqual(["s1-hd", "s2-4k"]);
    await transferAndMove(sandbox, search.snapshot!.id, "s1-hd");
    // Even if the wrong-season 4K is transferred, its title proves no coverage → no block.
    const wrong = await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "s2-4k" });
    expect(wrong.staging.some((f) => f.isVideo)).toBe(true);
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
  });

  it("P1: a 4K candidate covering only PART of the season does not block closing a complete 1080p season", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show 1080p WEB-DL 全集" },
          { id: "uhd-part", title: "Show S01E01 2160p WEB-DL" },
        ],
      },
      packs: {
        hd: {
          files: [
            { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
            { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
          ],
        },
        "uhd-part": { files: [{ path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 8_000 }] },
      },
      need: ["S01E01", "S01E02"],
    });
    const search = await sandbox.searchResources("show");
    expect(search.snapshot!.candidates.map((c) => c.id)).toEqual(["hd", "uhd-part"]);
    await transferAndMove(sandbox, search.snapshot!.id, "hd");
    expect((await sandbox.markObtained({ codes: ["S01E01", "S01E02"] })).confirmed).toEqual([
      "S01E01",
      "S01E02",
    ]);
    expect(sandbox.isCoverageMet()).toBe(true);
  });
});

describe("first-intake quality — P2/P2' lifecycle of a verified higher copy", () => {
  it("P2': a verified 4K copy whose staged files were all discarded stops blocking the mark (no deadlock)", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show S01E01 1080p WEB-DL" },
          { id: "uhd", title: "Show S01E01 2160p WEB-DL" },
        ],
      },
      packs: {
        hd: { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] },
        uhd: { files: [{ path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 8_000 }] },
      },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    await transferAndMove(sandbox, search.snapshot!.id, "hd");
    const second = await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "uhd" });
    const uhdVideos = second.staging.filter((f) => f.isVideo && f.path.includes("2160p"));
    await sandbox.deleteFiles({ directory: "staging", fileIds: uhdVideos.map((f) => f.id) });
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
  });

  it("P2': a verified 4K copy moved into the season and then deleted no longer blocks the mark", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show S01E01 1080p WEB-DL" },
          { id: "uhd", title: "Show S01E01 2160p WEB-DL" },
        ],
      },
      packs: {
        hd: { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] },
        uhd: { files: [{ path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 8_000 }] },
      },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    await transferAndMove(sandbox, search.snapshot!.id, "hd");
    const second = await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "uhd" });
    const uhdVideos = second.staging.filter((f) => f.isVideo && f.path.includes("2160p"));
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: uhdVideos.map((f) => f.id) }] });
    const moved = await sandbox.deleteFiles({
      directory: "season",
      season: 1,
      fileIds: uhdVideos.map((f) => f.id),
    });
    expect(moved.deleted).toEqual(uhdVideos.map((f) => f.id));
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
  });

  it("a staged copy whose file name proves no quality never blocks the mark", async () => {
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show S01E01 1080p WEB-DL" },
          { id: "plain", title: "Show S01E01 2160p WEB-DL" },
        ],
      },
      packs: {
        hd: { files: [{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }] },
        // Title claims 2160p; the file name carries no quality info at all.
        plain: { files: [{ path: "Show.S01E01.mkv", sizeBytes: 2_000 }] },
      },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    await transferAndMove(sandbox, search.snapshot!.id, "hd");
    await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "plain" });
    expect((await sandbox.markObtained({ codes: ["S01E01"] })).confirmed).toEqual(["S01E01"]);
  });
});
