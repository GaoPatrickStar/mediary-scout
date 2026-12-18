import { describe, expect, it } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { Storage115Simulator, type StorageV2 } from "../src/acquisition-v2/storage-115-simulator.js";
import { Pan123AuthError } from "../src/pan123-client.js";

/**
 * Landed-name normalization: files a run moves into a Season directory are
 * renamed by the system to the media library's display form `标题 SxxEyy.ext`
 * (videos and their sibling subtitles), regardless of how messy the provider's
 * original names were. Only the files moved in that call are touched.
 */
async function setup(opts: {
  packs: Record<string, { files: Array<{ path: string; sizeBytes: number }> }>;
  title?: string;
  need?: string[];
}) {
  const provider = new FakeResourceProviderV2({
    results: { 仙逆: [{ id: "pack", title: "仙逆 4K 全集" }] },
  });
  const storage = new Storage115Simulator({ packs: opts.packs });
  const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
  const season = await storage.createDirectory({ name: "Season 01", parentId: "root" });
  const sandbox = new TaskSandbox({
    provider,
    storage,
    stagingDirectoryId: staging,
    targetSeasonDirectoryIds: { 1: season },
    need: opts.need ?? ["S01E02"],
    ...(opts.title === undefined ? {} : { canonicalTitle: opts.title }),
  });
  return { sandbox, storage, season };
}

describe("TaskSandbox — canonical landing names", () => {
  it("renames a landed video and its sibling subtitle to 标题 SxxEyy.ext", async () => {
    const { sandbox } = await setup({
      title: "仙逆",
      packs: {
        pack: {
          files: [
            { path: "仙逆合集/02_4K.mp4", sizeBytes: 100 },
            { path: "仙逆合集/02_4K.zh.ass", sizeBytes: 1 },
          ],
        },
      },
    });
    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    const video = transfer.staging.find((f) => f.isVideo)!;
    const subtitle = transfer.staging.find((f) => f.isSubtitle)!;

    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [video.id, subtitle.id] }] });

    const names = (await sandbox.inspectTargetDir({ season: 1 })).map((f) => f.path).sort();
    expect(names).toEqual(["仙逆 S01E02.mp4", "仙逆 S01E02.zh.ass"]);
  });

  it("handles English-library names, E-prefixed names and season-less 第N集 names", async () => {
    const packs = {
      pack: {
        files: [
          { path: "Pack/Renegade.Immortal.S01E05.2023.2160p.WEB-DL.H265.DDP2.0 .mkv", sizeBytes: 9 },
          { path: "Pack/E006 2020.2160p.WEB-DL.H265.AAC.mp4", sizeBytes: 9 },
          { path: "Pack/第7集.mp4", sizeBytes: 9 },
        ],
      },
    };
    const { sandbox } = await setup({ title: "仙逆", packs, need: ["S01E05", "S01E06", "S01E07"] });
    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: transfer.staging.filter((f) => f.isVideo).map((f) => f.id) }],
    });
    const names = (await sandbox.inspectTargetDir({ season: 1 })).map((f) => f.path).sort();
    expect(names).toEqual(["仙逆 S01E05.mkv", "仙逆 S01E06.mp4", "仙逆 S01E07.mp4"]);
  });

  it("leaves an already-canonical name alone and suffixes a collision instead of overwriting", async () => {
    const { sandbox, storage, season } = await setup({
      title: "仙逆",
      packs: {
        old: { files: [{ path: "仙逆 S01E02.mkv", sizeBytes: 100 }] },
        pack: { files: [{ path: "Pack/02 4k.mkv", sizeBytes: 90 }] },
      },
    });
    await storage.transferCandidate({ candidateId: "old", intoDirectoryId: season });
    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    const video = transfer.staging.find((f) => f.isVideo)!;

    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [video.id] }] });

    const names = (await sandbox.inspectTargetDir({ season: 1 })).map((f) => f.path).sort();
    expect(names).toEqual(["仙逆 S01E02 (2).mkv", "仙逆 S01E02.mkv"]);
  });

  it("continues other renames when one fails and leaves that video's subtitles untouched", async () => {
    const { sandbox, storage } = await setup({
      title: "仙逆",
      need: ["S01E05", "S01E06"],
      packs: {
        pack: {
          files: [
            { path: "Pack/05 4K.mkv", sizeBytes: 100 },
            { path: "Pack/05 4K.zh.ass", sizeBytes: 1 },
            { path: "Pack/06 4K.mp4", sizeBytes: 100 },
          ],
        },
      },
    });
    const originalRename = storage.renameFile.bind(storage);
    storage.renameFile = async (input) => {
      if (input.newName.includes("S01E05")) throw new Error("boom");
      return originalRename(input);
    };
    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: transfer.staging.map((f) => f.id) }],
    });
    const names = (await sandbox.inspectTargetDir({ season: 1 })).map((f) => f.path).sort();
    expect(names).toEqual(["05 4K.mkv", "05 4K.zh.ass", "仙逆 S01E06.mp4"]);
  });

  it("keeps the original names when no canonicalTitle is configured", async () => {
    const { sandbox } = await setup({
      packs: { pack: { files: [{ path: "Pack/02_4K.mp4", sizeBytes: 100 }] } },
    });
    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    const video = transfer.staging.find((f) => f.isVideo)!;
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [video.id] }] });
    const names = (await sandbox.inspectTargetDir({ season: 1 })).map((f) => f.path);
    expect(names).toEqual(["02_4K.mp4"]);
  });

  it("isolates collisions and subtitle pairing per drive in multi-drive storage", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        仙逆: [{ id: "pack_123", title: "仙逆 123" }],
      },
    });
    const sim123 = new Storage115Simulator({
      packs: {
        pack_123: {
          files: [
            { path: "Pack/02_2160p_WEB-DL.mp4", sizeBytes: 100 },
            { path: "Pack/02_2160p_WEB-DL_CHS.ass", sizeBytes: 1 },
          ],
        },
      },
    });
    const simQuark = new Storage115Simulator({
      packs: {
        existing_qk: {
          files: [{ path: "仙逆 S01E02.mp4", sizeBytes: 120 }],
        },
      },
    });

    const stage123 = await sim123.createDirectory({ name: "staging", parentId: "root" });
    const season123 = await sim123.createDirectory({ name: "Season 01", parentId: "root" });
    const stageQuark = await simQuark.createDirectory({ name: "staging", parentId: "root" });
    const seasonQuark = await simQuark.createDirectory({ name: "Season 01", parentId: "root" });
    await simQuark.transferCandidate({ candidateId: "existing_qk", intoDirectoryId: seasonQuark });

    const scopeId = (driveId: string, rawId: string) => `${driveId}::${rawId}`;
    const parseScoped = (id: string) => {
      const idx = id.indexOf("::");
      return idx > 0 ? { driveId: id.slice(0, idx), rawId: id.slice(idx + 2) } : { driveId: "cs_123", rawId: id };
    };
    const multiStorage: StorageV2 = {
      transferCandidate: async (input) => {
        const res = await sim123.transferCandidate({
          candidateId: input.candidateId,
          intoDirectoryId: stage123,
        });
        return {
          ...res,
          materializedFileIds: res.materializedFileIds.map((id) => scopeId("cs_123", id)),
        };
      },
      listTree: async (input) => {
        if (input.directoryId === "__multi_staging__") {
          const [a, b] = await Promise.all([
            sim123.listTree({ directoryId: stage123 }),
            simQuark.listTree({ directoryId: stageQuark }),
          ]);
          return [
            ...a.map((f) => ({ ...f, id: scopeId("cs_123", f.id) })),
            ...b.map((f) => ({ ...f, id: scopeId("cs_quark", f.id) })),
          ];
        }
        const [a, b] = await Promise.all([
          sim123.listTree({ directoryId: season123 }),
          simQuark.listTree({ directoryId: seasonQuark }),
        ]);
        return [
          ...a.map((f) => ({ ...f, id: scopeId("cs_123", f.id) })),
          ...b.map((f) => ({ ...f, id: scopeId("cs_quark", f.id) })),
        ];
      },
      moveFiles: async (input) => {
        const ids123 = input.fileIds.map((id) => parseScoped(id).rawId);
        const res = await sim123.moveFiles({
          targetDirectoryId: season123,
          fileIds: ids123,
        });
        return { moved: res.moved.map((id) => scopeId("cs_123", id)) };
      },
      renameFile: async (input) => {
        const { driveId, rawId } = parseScoped(input.fileId);
        const targetSim = driveId === "cs_quark" ? simQuark : sim123;
        const targetDir = driveId === "cs_quark" ? seasonQuark : season123;
        await targetSim.renameFile({
          directoryId: targetDir,
          fileId: rawId,
          newName: input.newName,
        });
      },
      deleteFiles: async (input) => {
        const ids123 = input.fileIds.map((id) => parseScoped(id).rawId);
        const res = await sim123.deleteFiles({ directoryId: stage123, fileIds: ids123 });
        return { deleted: res.deleted.map((id) => scopeId("cs_123", id)) };
      },
      removeDirectory: async () => ({ removed: [] }),
      createDirectory: async (input) => sim123.createDirectory(input),
      candidateLinkKind: () => "share",
      listSubdirectories: async () => [],
    };

    const sandbox = new TaskSandbox({
      provider,
      storage: multiStorage,
      stagingDirectoryId: "__multi_staging__",
      targetSeasonDirectoryIds: { 1: "__multi_season_1__" },
      need: ["S01E02"],
      canonicalTitle: "仙逆",
    });

    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack_123",
    });
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: transfer.staging.map((f) => f.id) }],
    });

    // 123 MUST rename cleanly to `仙逆 S01E02.mp4` + `仙逆 S01E02_CHS.ass`, NOT ` (2)` because Quark had it!
    const names123 = (await sim123.listTree({ directoryId: season123 })).map((f) => f.path).sort();
    expect(names123).toEqual(["仙逆 S01E02.mp4", "仙逆 S01E02_CHS.ass"]);
    const namesQuark = (await simQuark.listTree({ directoryId: seasonQuark })).map((f) => f.path).sort();
    expect(namesQuark).toEqual(["仙逆 S01E02.mp4"]);

    // Original filename was preserved before renaming so runner-v2 can extract quality metadata
    const observed = sandbox.observedOriginalFileNames();
    expect(Object.values(observed)).toContain("02_2160p_WEB-DL.mp4");
  });

  it("detects case-insensitive collisions and pairs underscore/hyphen/bracket subtitles", async () => {
    const { sandbox, storage, season } = await setup({
      title: "Show",
      need: ["S01E02"],
      packs: {
        old: { files: [{ path: "show s01e02.MKV", sizeBytes: 100 }] },
        pack: {
          files: [
            { path: "Pack/02_1080p.mkv", sizeBytes: 90 },
            { path: "Pack/02_1080p-sc.srt", sizeBytes: 1 },
            { path: "Pack/02_1080p[简繁].ass", sizeBytes: 1 },
          ],
        },
      },
    });
    await storage.transferCandidate({ candidateId: "old", intoDirectoryId: season });
    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: transfer.staging.map((f) => f.id) }],
    });

    const names = (await sandbox.inspectTargetDir({ season: 1 })).map((f) => f.path).sort();
    expect(names).toEqual([
      "Show S01E02 (2)-sc.srt",
      "Show S01E02 (2).mkv",
      "Show S01E02 (2)[简繁].ass",
      "show s01e02.MKV",
    ]);
  });

  it("aborts remaining renames on auth/rate-limit error, emits landing_rename_deferred, and keeps files landed", async () => {
    const { sandbox, storage } = await setup({
      title: "仙逆",
      need: ["S01E01", "S01E02", "S01E03"],
      packs: {
        pack: {
          files: [
            { path: "Pack/01_4K.mp4", sizeBytes: 100 },
            { path: "Pack/02_4K.mp4", sizeBytes: 100 },
            { path: "Pack/03_4K.mp4", sizeBytes: 100 },
          ],
        },
      },
    });
    let renameCalls = 0;
    storage.renameFile = async () => {
      renameCalls += 1;
      throw new Pan123AuthError("token expired");
    };

    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: transfer.staging.map((f) => f.id) }],
    });

    // Stopped immediately on the first auth failure instead of hammering 3 times
    expect(renameCalls).toBe(1);
    // All 3 files remain safely landed in Season 01 with original names
    const landed = (await sandbox.inspectTargetDir({ season: 1 })).map((f) => f.path).sort();
    expect(landed).toEqual(["01_4K.mp4", "02_4K.mp4", "03_4K.mp4"]);
    expect(sandbox.pendingRenameFileIds()).toHaveLength(3);
    expect(sandbox.auditTrail().some((e) => e.type === "landing_rename_deferred")).toBe(true);
  });

  it("safely recovers unique (2) collision suffix after normal dedup deleteFiles without touching 4-digit years", async () => {
    const { sandbox, storage, season } = await setup({
      title: "仙逆",
      need: ["S01E02"],
      packs: {
        old: { files: [{ path: "仙逆 S01E02.mkv", sizeBytes: 50 }] },
        pack: {
          files: [
            { path: "Pack/02_2160p.mkv", sizeBytes: 200 },
            { path: "Pack/02_2160p.zh.ass", sizeBytes: 1 },
          ],
        },
      },
    });
    await storage.transferCandidate({ candidateId: "old", intoDirectoryId: season });
    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: transfer.staging.map((f) => f.id) }],
    });

    const beforeDedup = await sandbox.inspectTargetDir({ season: 1 });
    expect(beforeDedup.map((f) => f.path).sort()).toEqual([
      "仙逆 S01E02 (2).mkv",
      "仙逆 S01E02 (2).zh.ass",
      "仙逆 S01E02.mkv",
    ]);

    // Dedup deletes the smaller old file -> the sole surviving (2) copy + subtitle recover cleanly
    const smallerOld = beforeDedup.find((f) => f.path === "仙逆 S01E02.mkv")!;
    const dedup = await sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [smallerOld.id] });
    expect(dedup.directory.map((f) => f.path).sort()).toEqual([
      "仙逆 S01E02.mkv",
      "仙逆 S01E02.zh.ass",
    ]);
  });

  it("normalizes single movie file + subtitles on flattenMovie, waits on multi-version packs until deleteFiles, and protects existing copies on replace", async () => {
    // Case 1: Single film inside wrapper -> normalized immediately on flattenMovie
    const provider1 = new FakeResourceProviderV2({
      results: { 盗梦空间: [{ id: "m1", title: "盗梦空间 2010 4K" }] },
    });
    const storage1 = new Storage115Simulator({
      packs: {
        m1: {
          files: [
            { path: "Inception.2010.2160p/Inception.2010.2160p.WEB-DL.HDR10.mkv", sizeBytes: 500 },
            { path: "Inception.2010.2160p/Inception.2010.2160p.WEB-DL.HDR10.zh.ass", sizeBytes: 1 },
          ],
        },
      },
    });
    const movieDir1 = await storage1.createDirectory({ name: "盗梦空间 (2010)", parentId: "root" });
    const sandbox1 = new TaskSandbox({
      provider: provider1,
      storage: storage1,
      stagingDirectoryId: movieDir1,
      targetMovieDirectoryId: movieDir1,
      need: ["MOVIE"],
      canonicalTitle: "盗梦空间",
      canonicalYear: 2010,
    });
    const s1 = await sandbox1.searchResources("盗梦空间");
    await sandbox1.transferCandidate({ snapshotId: s1.snapshot!.id, candidateId: "m1" });
    const flat1 = await sandbox1.flattenMovie();
    expect(flat1.movie.map((f) => f.path).sort()).toEqual([
      "盗梦空间 (2010).mkv",
      "盗梦空间 (2010).zh.ass",
    ]);
    expect(Object.values(sandbox1.observedOriginalFileNames())).toContain(
      "Inception.2010.2160p.WEB-DL.HDR10.mkv",
    );

    // Case 2: Multi-version pack (1080p + 4K) -> waits until agent deletes unwanted version, then normalizes
    const storage2 = new Storage115Simulator({
      packs: {
        m1: {
          files: [
            { path: "Bundle/Inception.2010.1080p.mkv", sizeBytes: 100 },
            { path: "Bundle/Inception.2010.2160p.REMUX.mkv", sizeBytes: 500 },
            { path: "Bundle/Inception.2010.2160p.REMUX_CHS.srt", sizeBytes: 1 },
          ],
        },
      },
    });
    const movieDir2 = await storage2.createDirectory({ name: "盗梦空间 (2010)", parentId: "root" });
    const sandbox2 = new TaskSandbox({
      provider: provider1,
      storage: storage2,
      stagingDirectoryId: movieDir2,
      targetMovieDirectoryId: movieDir2,
      need: ["MOVIE"],
      canonicalTitle: "盗梦空间",
      canonicalYear: 2010,
    });
    const s2 = await sandbox2.searchResources("盗梦空间");
    await sandbox2.transferCandidate({ snapshotId: s2.snapshot!.id, candidateId: "m1" });
    const flat2 = await sandbox2.flattenMovie();
    // Still 2 videos -> neither renamed yet
    expect(flat2.movie.map((f) => f.path).sort()).toEqual([
      "Inception.2010.1080p.mkv",
      "Inception.2010.2160p.REMUX.mkv",
      "Inception.2010.2160p.REMUX_CHS.srt",
    ]);
    const file1080 = flat2.movie.find((f) => f.path.includes("1080p"))!;
    const afterDelete = await sandbox2.deleteFiles({ directory: "staging", fileIds: [file1080.id] });
    // Now 1 main video remains -> normalized to `盗梦空间 (2010).mkv` + subtitle, year `(2010)` untouched!
    expect(afterDelete.directory.map((f) => f.path).sort()).toEqual([
      "盗梦空间 (2010).mkv",
      "盗梦空间 (2010)_CHS.srt",
    ]);

    // Case 3: Protect existing copy (replace/upgrade verification) -> new file gets ` (2)`, old file untouched
    const storage3 = new Storage115Simulator({
      packs: {
        old: { files: [{ path: "盗梦空间 (2010).mkv", sizeBytes: 100 }] },
        m1: { files: [{ path: "New/Inception.2010.2160p.mkv", sizeBytes: 500 }] },
      },
    });
    const movieDir3 = await storage3.createDirectory({ name: "盗梦空间 (2010)", parentId: "root" });
    await storage3.transferCandidate({ candidateId: "old", intoDirectoryId: movieDir3 });
    const sandbox3 = new TaskSandbox({
      provider: provider1,
      storage: storage3,
      stagingDirectoryId: movieDir3,
      targetMovieDirectoryId: movieDir3,
      need: ["MOVIE"],
      canonicalTitle: "盗梦空间",
      canonicalYear: 2010,
      protectExistingFiles: true,
    });
    await sandbox3.captureProtectedFiles();
    const s3 = await sandbox3.searchResources("盗梦空间");
    await sandbox3.transferCandidate({ snapshotId: s3.snapshot!.id, candidateId: "m1" });
    const flat3 = await sandbox3.flattenMovie();
    expect(flat3.movie.map((f) => f.path).sort()).toEqual([
      "盗梦空间 (2010) (2).mkv",
      "盗梦空间 (2010).mkv",
    ]);
  });
});
