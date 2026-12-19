import { describe, expect, it } from "vitest";
import {
  SHARE_PREVIEW_BUDGET,
  SharePreviewBudget,
  buildSelectionEvidence,
  rankCandidatesByEvidence,
  summarizeSelectionEvidence,
  type SelectionEvidence,
} from "../src/acquisition-v2/share-preview.js";
import type { SharePreviewListing } from "../src/ports.js";

const NEED = ["S01E01", "S01E02"];

function listing(files: Array<{ path: string; sizeBytes?: number; isFolder?: boolean }>, status: "complete" | "partial" = "complete"): SharePreviewListing {
  return {
    status,
    requests: 1,
    files: files.map((f) => ({
      path: f.path,
      name: f.path.split("/").pop()!,
      ...(f.sizeBytes === undefined ? {} : { sizeBytes: f.sizeBytes }),
      ...(f.isFolder ? { isFolder: true } : {}),
    })),
  };
}

function evidenceFor(candidateId: string, files: Array<{ path: string; sizeBytes?: number }>, need = NEED): SelectionEvidence {
  return buildSelectionEvidence({ candidateId, listing: listing(files), need });
}

describe("share-preview — budget (CN-01 design ceilings)", () => {
  it("caps shares at 4, requests at 8 and wall clock at 5s", () => {
    let now = 0;
    const budget = new SharePreviewBudget({ now: () => now });
    expect(SHARE_PREVIEW_BUDGET).toEqual({ maxShares: 4, maxRequests: 8, maxWallMs: 5000, maxConcurrency: 2 });
    for (let i = 0; i < 4; i += 1) {
      expect(budget.canStartShare()).toBe(true);
      budget.recordShare();
      budget.recordRequests(2);
    }
    expect(budget.requestsUsed).toBe(8);
    expect(budget.canStartShare()).toBe(false);
    expect(budget.canRequest()).toBe(false);

    const slow = new SharePreviewBudget({ now: () => now });
    now = 5001;
    expect(slow.canStartShare()).toBe(false);
    expect(slow.remainingMs()).toBe(0);
  });
});

describe("share-preview — SelectionEvidence from a real file listing", () => {
  it("maps target episodes, ignores folders/extras/non-video, keeps the largest file per episode", () => {
    const ev = buildSelectionEvidence({
      candidateId: "c1",
      drive: "123",
      need: NEED,
      listing: listing([
        { path: "Season 1", isFolder: true },
        { path: "Season 1/Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
        { path: "Season 1/Show.S01E01.1080p.WEB-DL.修复版.mkv", sizeBytes: 3_000 },
        { path: "Season 1/Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 2_500 },
        { path: "Season 1/Show.S01E02.sample.mkv", sizeBytes: 50 },
        { path: "Season 1/Show.S01E02.nfo", sizeBytes: 10 },
        { path: "Season 1/Show.S01E03.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
      ]),
    });
    expect(ev.listingStatus).toBe("complete");
    expect(ev.episodes.map((e) => e.code)).toEqual(["S01E01", "S01E02"]);
    expect(ev.episodes[0]).toMatchObject({ code: "S01E01", ext: ".mkv", bytes: 3_000, source: "webdl" });
    expect(ev.episodes[0]!.originByField["bytes"]).toBe("metadata");
    expect(ev.episodes[0]!.originByField["code"]).toBe("filename");
    expect(ev.reasonCodes).toContain("extras_ignored");
  });

  it("an unavailable / missing listing yields unavailable evidence with no episodes (never guessed)", () => {
    const ev = buildSelectionEvidence({
      candidateId: "c2",
      listing: { status: "unavailable", files: [], reason: "share_listing_failed", requests: 1 },
      need: NEED,
    });
    expect(ev.listingStatus).toBe("unavailable");
    expect(ev.episodes).toEqual([]);
    expect(ev.reasonCodes).toContain("preview_unavailable");
    expect(ev.reasonCodes).toContain("share_listing_failed");
  });

  it("summarizes coverage, avg bytes per episode and MKV share", () => {
    const ev = evidenceFor("c1", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mp4", sizeBytes: 4_000 },
    ]);
    expect(summarizeSelectionEvidence(ev, NEED)).toEqual({
      listingStatus: "complete",
      episodesCovered: 2,
      needCount: 2,
      avgBytesPerEpisode: 3_000,
      mkvRatio: 0.5,
      reasonCodes: ["preview_complete"],
    });
  });
});

describe("share-preview — CN-01 selection rules", () => {
  function rank(
    candidates: Array<{ id: string; title: string; drive?: string; driveLabel?: string }>,
    evidence: SelectionEvidence[],
  ) {
    return rankCandidatesByEvidence(candidates, {
      need: NEED,
      evidenceByCandidate: new Map(evidence.map((e) => [e.candidateId, e])),
      drivePriority: ["123", "quark"],
    }).map((c) => c.id);
  }

  it("必验1: 等覆盖 123 未知 vs 夸克仅标题 4K / 仅更大 MKV → 123 优先", () => {
    // 123 files carry no quality words (unknown); quark files are 1080p MKV and larger.
    const ev123 = evidenceFor("c123", [
      { path: "Show.S01E01.mkv", sizeBytes: 1_000 },
      { path: "Show.S01E02.mkv", sizeBytes: 1_000 },
    ]);
    const evQuark = evidenceFor("cquark", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
    ]);
    const ranked = rank(
      [
        { id: "cquark", title: "Show 2160p 全集", drive: "quark" },
        { id: "c123", title: "Show 全集", drive: "123" },
      ],
      [ev123, evQuark],
    );
    expect(ranked).toEqual(["c123", "cquark"]);
  });

  it("必验1: 同盘同等体积 MKV 对 MP4 → MKV 优先", () => {
    const evMp4 = evidenceFor("mp4", [
      { path: "Show.S01E01.1080p.WEB-DL.mp4", sizeBytes: 2_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mp4", sizeBytes: 2_000 },
    ]);
    const evMkv = evidenceFor("mkv", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
    ]);
    const ranked = rank(
      [
        { id: "mp4", title: "Show 1080p 全集", drive: "123" },
        { id: "mkv", title: "Show 1080p 全集", drive: "123" },
      ],
      [evMp4, evMkv],
    );
    expect(ranked).toEqual(["mkv", "mp4"]);
  });

  it("必验1: 实际 4K MP4 胜 1080p MKV（可信画质跨盘胜出）", () => {
    const ev1080 = evidenceFor("hd", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 8_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 8_000 },
    ]);
    const ev4k = evidenceFor("uhd", [
      { path: "Show.S01E01.2160p.WEB-DL.mp4", sizeBytes: 6_000 },
      { path: "Show.S01E02.2160p.WEB-DL.mp4", sizeBytes: 6_000 },
    ]);
    const ranked = rank(
      [
        { id: "hd", title: "Show 1080p 全集", drive: "123" },
        { id: "uhd", title: "Show 4K 全集", drive: "quark" },
      ],
      [ev1080, ev4k],
    );
    expect(ranked).toEqual(["uhd", "hd"]);
  });

  it("必验2: 两盘 1080p vs 可信 4K → 4K；整季无降档且至少一集更优才判优", () => {
    const ev1080 = evidenceFor("hd", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
    ]);
    const evMixed = evidenceFor("mixed", [
      { path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 9_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
    ]);
    // Every episode comparable, none lower, at least one higher → provably better.
    expect(
      rank(
        [
          { id: "hd", title: "Show 全集", drive: "123" },
          { id: "mixed", title: "Show 全集", drive: "quark" },
        ],
        [ev1080, evMixed],
      ),
    ).toEqual(["mixed", "hd"]);

    // A cross-tier season (one episode HIGHER, one LOWER) is NOT provably better.
    const evCross = evidenceFor("cross", [
      { path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 9_000 },
      { path: "Show.S01E02.720p.WEB-DL.mkv", sizeBytes: 1_000 },
    ]);
    expect(
      rank(
        [
          { id: "hd", title: "Show 全集", drive: "123" },
          { id: "cross", title: "Show 全集", drive: "quark" },
        ],
        [ev1080, evCross],
      ),
    ).toEqual(["hd", "cross"]);

    // Only ONE episode listed in 4K (the rest unknown) → cannot infer the season → no win.
    const evOne4k = evidenceFor("one4k", [{ path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 9_000 }]);
    expect(
      rank(
        [
          { id: "hd", title: "Show 全集", drive: "123" },
          { id: "one4k", title: "Show 全集", drive: "quark" },
        ],
        [ev1080, evOne4k],
      ),
    ).toEqual(["hd", "one4k"]);
  });

  it("必验2: 大花絮包不抬高平均；同等条件可比正片均值更高者优先（同盘）", () => {
    const evSmall = evidenceFor("small", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 2_000 },
      { path: "Show.S01E02.花絮.mkv", sizeBytes: 90_000 },
    ]);
    const evBig = evidenceFor("big", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 3_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 3_000 },
    ]);
    expect(evSmall.episodes.find((e) => e.code === "S01E02")!.bytes).toBe(2_000);
    const ranked = rank(
      [
        { id: "small", title: "Show 1080p 全集", drive: "123" },
        { id: "big", title: "Show 1080p 全集", drive: "123" },
      ],
      [evSmall, evBig],
    );
    expect(ranked).toEqual(["big", "small"]);
  });

  it("必验3: 错季 / 缺集 / 目录不全 的分支", () => {
    // Wrong season listing → 0 covered need episodes → after the covering candidate.
    const evWrongSeason = buildSelectionEvidence({
      candidateId: "s2",
      listing: listing([
        { path: "Show.S02E01.2160p.WEB-DL.mkv", sizeBytes: 9_000 },
        { path: "Show.S02E02.2160p.WEB-DL.mkv", sizeBytes: 9_000 },
      ]),
      need: NEED,
    });
    const evOk = evidenceFor("ok", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
    ]);
    expect(
      rank(
        [
          { id: "s2", title: "Show 第二季 2160p 全集", drive: "123" },
          { id: "ok", title: "Show 第一季 1080p 全集", drive: "quark" },
        ],
        [evWrongSeason, evOk],
      ),
    ).toEqual(["ok", "s2"]);

    // Missing one episode → lower coverage than the complete pack.
    const evPartialCoverage = evidenceFor("part", [{ path: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 9_000 }]);
    expect(
      rank(
        [
          { id: "part", title: "Show 全集", drive: "123" },
          { id: "ok", title: "Show 全集", drive: "123" },
        ],
        [evPartialCoverage, evOk],
      ),
    ).toEqual(["ok", "part"]);

    // Partial listing still counts only the episodes it actually showed.
    const evPartialListing = buildSelectionEvidence({
      candidateId: "pl",
      need: NEED,
      listing: listing([{ path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 4_000 }], "partial"),
    });
    expect(evPartialListing.listingStatus).toBe("partial");
    expect(evPartialListing.episodes.map((e) => e.code)).toEqual(["S01E01"]);
    expect(evPartialListing.reasonCodes).toContain("preview_partial");
  });

  it("必验3: 拒绝访问/预览不可用 → 该候选按未知处理，不被拒绝，也不抢主盘", () => {
    const evUnavailable = buildSelectionEvidence({
      candidateId: "c123",
      listing: { status: "unavailable", files: [], reason: "share_listing_failed", requests: 1 },
      need: NEED,
    });
    const evOk = evidenceFor("cquark", [
      { path: "Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
      { path: "Show.S01E02.1080p.WEB-DL.mkv", sizeBytes: 4_000 },
    ]);
    const ranked = rank(
      [
        { id: "c123", title: "Show 全集", drive: "123" },
        { id: "cquark", title: "Show 1080p 全集", drive: "quark" },
      ],
      [evUnavailable, evOk],
    );
    // Unknown coverage on the primary drive loses to a verified complete pack,
    // but the candidate is still present (never dropped).
    expect(ranked).toEqual(["cquark", "c123"]);
  });

  it("title alone never decides across drives (title 4K on quark loses to the 123 baseline)", () => {
    const ranked = rankCandidatesByEvidence(
      [
        { id: "cquark", title: "Show 2160p 全集", drive: "quark" },
        { id: "c123", title: "Show 全集", drive: "123" },
      ],
      { need: NEED, evidenceByCandidate: new Map(), drivePriority: ["123", "quark"] },
    ).map((c) => c.id);
    expect(ranked).toEqual(["c123", "cquark"]);
  });
});
