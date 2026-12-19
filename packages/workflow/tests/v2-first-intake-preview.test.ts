import { describe, expect, it, vi } from "vitest";
import { TaskSandbox, type SharePreviewPort } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2, type SimResourceCandidate } from "../src/acquisition-v2/fake-provider.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";
import type { SharePreviewListing } from "../src/ports.js";

/**
 * CN-01 v1.1 — read-only share preview before the agent decides: bounded (≤4 shares,
 * ≤8 requests), round-robin across drives, best-effort (failure = unknown), and the
 * primary drive (123) only yields to a PROVABLY better listing.
 */

function listingOf(
  files: Array<{ path: string; sizeBytes?: number }>,
  requests = 1,
  status: "complete" | "partial" | "unavailable" = "complete",
): SharePreviewListing {
  return {
    status,
    requests,
    files: files.map((f) => ({
      path: f.path,
      name: f.path.split("/").pop()!,
      ...(f.sizeBytes === undefined ? {} : { sizeBytes: f.sizeBytes }),
    })),
  };
}

async function makeSandbox(opts: {
  results: Record<string, SimResourceCandidate[]>;
  need: string[];
  preview: SharePreviewPort;
  drivePriority?: string[];
  availableDrives?: string[];
}) {
  const provider = new FakeResourceProviderV2({ results: opts.results });
  const storage = new Storage115Simulator({ packs: {} });
  const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
  const seasonDirId = await storage.createDirectory({ name: "Season 1", parentId: "root" });
  const sandbox = new TaskSandbox({
    provider,
    storage,
    stagingDirectoryId,
    targetSeasonDirectoryIds: { 1: seasonDirId },
    need: opts.need,
    sharePreview: opts.preview,
    shareLinkOf: (candidateId) => ({ url: `https://share.example/${candidateId}` }),
    ...(opts.drivePriority === undefined ? {} : { drivePriority: opts.drivePriority }),
    ...(opts.availableDrives === undefined ? {} : { availableDrives: opts.availableDrives }),
  });
  return { sandbox };
}

describe("CN-01 — read-only preview before selection", () => {
  it("a verified 4K listing on 夸克 beats the 123 1080p baseline; the view carries the listing summary", async () => {
    const previewed: string[] = [];
    const listings: Record<string, SharePreviewListing> = {
      c123: listingOf([
        { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
        { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
      ]),
      cquark: listingOf([
        { path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 9_000 },
        { path: "Show.S01E02.2160p.WEB-DL.mkv", sizeBytes: 9_000 },
      ]),
    };
    const preview: SharePreviewPort = {
      preview: async ({ candidateId }) => {
        previewed.push(candidateId);
        return listings[candidateId]!;
      },
    };
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "c123", title: "Show 全集", drive: "123" },
          { id: "cquark", title: "Show 4K 全集", drive: "quark" },
        ],
      },
      need: ["S01E01", "S01E02"],
      preview,
      drivePriority: ["123", "quark"],
    });
    const result = await sandbox.searchResources("show");
    expect(result.snapshot!.candidates.map((c) => c.id)).toEqual(["cquark", "c123"]);
    const quark = result.snapshot!.candidates[0]!;
    expect(quark.selection).toMatchObject({
      listingStatus: "complete",
      episodesCovered: 2,
      needCount: 2,
      mkvRatio: 1,
    });
    expect(previewed.sort()).toEqual(["c123", "cquark"]);

    await sandbox.primeRawSnapshot("show");
    const doc = sandbox.viewResourceSnapshot().document;
    expect(doc).toContain("Show 4K 全集 · 画质 4K（标题，未验证） · 清单 2/2集 MKV");
  });

  it("123 protection: an unknown-quality 123 baseline beats a 夸克 listing that only claims 4K / is just bigger", async () => {
    const preview: SharePreviewPort = {
      preview: async ({ candidateId }) =>
        candidateId === "c123"
          ? listingOf([
              { path: "Show.S01E01.mkv", sizeBytes: 1_000 },
              { path: "Show.S01E02.mkv", sizeBytes: 1_000 },
            ])
          : listingOf([
              { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 6_000 },
              { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 6_000 },
            ]),
    };
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "cquark", title: "Show 2160p 全集", drive: "quark" },
          { id: "c123", title: "Show 全集", drive: "123" },
        ],
      },
      need: ["S01E01", "S01E02"],
      preview,
      drivePriority: ["123", "quark"],
    });
    const result = await sandbox.searchResources("show");
    expect(result.snapshot!.candidates.map((c) => c.id)).toEqual(["c123", "cquark"]);
  });

  it("budget: at most 4 shares previewed and at most 8 directory requests per task", async () => {
    const previewed: string[] = [];
    let requests = 0;
    const preview: SharePreviewPort = {
      preview: async ({ candidateId, maxRequests }) => {
        previewed.push(candidateId);
        requests += 1;
        return listingOf([{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }], 2);
      },
    };
    const candidates = Array.from({ length: 10 }, (_, i) => ({
      id: `c${i}`,
      title: `Show 1080p 全集 #${i}`,
      drive: "123",
    }));
    const { sandbox } = await makeSandbox({
      results: { show: candidates },
      need: ["S01E01"],
      preview,
    });
    const result = await sandbox.searchResources("show");
    expect(previewed).toHaveLength(4);
    expect(result.snapshot!.candidates).toHaveLength(10);
    // 4 previews × 2 requests recorded ≤ 8 (the budget cap).
    expect(requests).toBeLessThanOrEqual(8);
  });

  it("preview failure is best-effort: unavailable listing → falls back to the title-hint order, candidate kept", async () => {
    const preview: SharePreviewPort = {
      preview: async () => listingOf([], 1, "unavailable"),
    };
    const { sandbox } = await makeSandbox({
      results: {
        show: [
          { id: "hd", title: "Show 1080p WEB-DL 全集", drive: "123" },
          { id: "uhd", title: "Show 2160p WEB-DL 全集", drive: "123" },
        ],
      },
      need: ["S01E01"],
      preview,
    });
    const result = await sandbox.searchResources("show");
    // No usable evidence → title hint still orders 4K first, nothing dropped.
    expect(result.snapshot!.candidates.map((c) => c.id)).toEqual(["uhd", "hd"]);
    expect(result.snapshot!.candidates[0]!.selection).toMatchObject({ listingStatus: "unavailable" });

    await sandbox.primeRawSnapshot("show");
    expect(sandbox.viewResourceSnapshot().document).toContain("· 清单不可用");
  });

  it("必验3: budget holds across 10 simulated runs — worst case ≤4 previews, ≤8 requests, <5s", async () => {
    let worstRequests = 0;
    let worstPreviews = 0;
    let worstMs = 0;
    for (let run = 0; run < 10; run += 1) {
      const previewed: string[] = [];
      let requests = 0;
      const preview: SharePreviewPort = {
        preview: async ({ candidateId }) => {
          previewed.push(candidateId);
          requests += 2;
          return listingOf([{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 }], 2);
        },
      };
      const candidates = Array.from({ length: 10 }, (_, i) => ({
        id: `c${i}`,
        title: `Show 1080p 全集 #${i}`,
        drive: i % 2 === 0 ? "123" : "quark",
      }));
      const started = Date.now();
      const { sandbox } = await makeSandbox({
        results: { show: candidates },
        need: ["S01E01"],
        preview,
        drivePriority: ["123", "quark"],
      });
      await sandbox.searchResources("show");
      worstMs = Math.max(worstMs, Date.now() - started);
      worstRequests = Math.max(worstRequests, requests);
      worstPreviews = Math.max(worstPreviews, previewed.length);
    }
    expect(worstPreviews).toBeLessThanOrEqual(4);
    expect(worstRequests).toBeLessThanOrEqual(8);
    expect(worstMs).toBeLessThan(5000);
  });

  it("P2: a preview that never returns is cut off at the 5s wall-clock budget → unavailable", async () => {
    vi.useFakeTimers();
    try {
      const preview: SharePreviewPort = {
        // Never resolves — models a hung 20s HTTP listing call.
        preview: () => new Promise<SharePreviewListing>(() => {}),
      };
      const { sandbox } = await makeSandbox({
        results: {
          show: [
            { id: "hd", title: "Show 1080p WEB-DL 全集", drive: "123" },
            { id: "uhd", title: "Show 2160p WEB-DL 全集", drive: "123" },
          ],
        },
        need: ["S01E01"],
        preview,
      });
      const started = Date.now();
      const pending = sandbox.searchResources("show");
      // Nothing resolves before the budget: the search must still be waiting at 4.9s.
      await vi.advanceTimersByTimeAsync(4_900);
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      // At 5s the deadline race resolves the preview as unavailable and the search returns.
      await vi.advanceTimersByTimeAsync(200);
      const result = await pending;
      expect(Date.now() - started).toBeGreaterThanOrEqual(5_000);
      expect(result.snapshot!.candidates[0]!.selection).toMatchObject({ listingStatus: "unavailable" });
      expect(result.snapshot!.candidates).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without a preview port nothing changes (legacy title-hint behaviour)", async () => {
    const provider = new FakeResourceProviderV2({
      results: {
        show: [
          { id: "hd", title: "Show 1080p 全集", drive: "123" },
          { id: "uhd", title: "Show 2160p 全集", drive: "123" },
        ],
      },
    });
    const storage = new Storage115Simulator({ packs: {} });
    const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId,
      targetSeasonDirectoryIds: { 1: await storage.createDirectory({ name: "Season 1", parentId: "root" }) },
      need: ["S01E01"],
    });
    const result = await sandbox.searchResources("show");
    expect(result.snapshot!.candidates.map((c) => c.id)).toEqual(["uhd", "hd"]);
    expect(result.snapshot!.candidates[0]!.selection).toBeUndefined();
  });
});
