import { describe, expect, it, vi } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { buildSandboxToolSet } from "../src/acquisition-v2/agent-loop.js";
import type { AssrtCandidate, AssrtProviderPort, AssrtSubtitleFile } from "../src/subtitle-provider.js";
import type { LocalSubtitleLandResult, LocalSubtitleLandingPort } from "../src/local-subtitles.js";

function makeProvider(options: {
  candidates?: AssrtCandidate[];
  filesById?: Record<number, AssrtSubtitleFile[]>;
  detailThrows?: boolean;
}): AssrtProviderPort {
  return {
    search: vi.fn(async () => options.candidates ?? []),
    detail: vi.fn(async (id: number) => {
      if (options.detailThrows) throw new Error("assrt detail down");
      return options.filesById?.[id] ?? [];
    }),
  };
}

function makeLocalPort(
  handler?: (input: { candidateId: number; files: AssrtSubtitleFile[] }) => Promise<LocalSubtitleLandResult>,
): { port: LocalSubtitleLandingPort; calls: Array<{ candidateId: number; files: AssrtSubtitleFile[] }> } {
  const calls: Array<{ candidateId: number; files: AssrtSubtitleFile[] }> = [];
  const port: LocalSubtitleLandingPort = {
    landAssrtFiles: async (input) => {
      calls.push(input);
      if (handler) return handler(input);
      return {
        status: "succeeded",
        landedCount: input.files.length,
        deduplicatedCount: 0,
        skippedCount: 0,
        landedFilenames: input.files.map((f) => f.filename),
        episodes: ["S01E01"],
        savedSubtitles: [],
      };
    },
  };
  return { port, calls };
}

describe("TaskSandbox — local persistent-volume subtitle flow", () => {
  it("primes and renders subtitle snapshot with community evidence", async () => {
    const { port } = makeLocalPort();
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    const assrt = makeProvider({
      candidates: [
        { id: 101, title: "绝命毒师 · Breaking.Bad.S01", lang: "简英 双语", voteScore: 95, releaseSite: "人人影视", uploadTime: "2026-01-01" },
      ],
    });
    await sandbox.primeSubtitleSnapshot("绝命毒师", assrt);
    const view = sandbox.viewSubtitleSnapshot();
    expect(view.candidateCount).toBe(1);
    expect(view.document).toContain("[101]");
    expect(view.document).toContain("★95");
    expect(view.document).toContain("组:人人影视");
  });

  it("transfers assrt subtitle package (including zip fallback) straight to localSubtitlePort without touching cloud storage", async () => {
    const { port, calls } = makeLocalPort(async (input) => ({
      status: "succeeded",
      landedCount: 2,
      deduplicatedCount: 0,
      skippedCount: 0,
      landedFilenames: ["Show.S01E01.chs.ass", "Show.S01E02.chs.ass"],
      episodes: ["S01E01", "S01E02"],
      savedSubtitles: [],
    }));
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    const assrt = makeProvider({
      candidates: [{ id: 202, title: "Show S01 ZIP", lang: "简体" }],
      filesById: {
        202: [{ filename: "Show.S01.zip", url: "https://assrt.test/download/202.zip" }],
      },
    });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const res = await sandbox.transferSubtitle({ candidateId: 202 });
    expect(res).toEqual({
      status: "succeeded",
      landedCount: 2,
      deduplicatedCount: 0,
      skippedCount: 0,
      landedFilenames: ["Show.S01E01.chs.ass", "Show.S01E02.chs.ass"],
      episodes: ["S01E01", "S01E02"],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.candidateId).toBe(202);
    // Local subtitle landing does not fabricate cloud staging transfer evidence.
    expect(await sandbox.hasTransferEvidence()).toBe(false);
  });

  it("refuses unknown candidateId not in snapshot", async () => {
    const { port } = makeLocalPort();
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 101, title: "A", lang: "简" }] }));
    await expect(sandbox.transferSubtitle({ candidateId: 999 })).rejects.toThrow("SANDBOX_SUBTITLE_NOT_IN_SNAPSHOT");
  });

  it("soft-fails cleanly on empty detail, provider error, or landing error", async () => {
    const { port } = makeLocalPort(async () => {
      throw new Error("zip corrupt");
    });
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });

    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 1, title: "A", lang: "简" }], detailThrows: true }));
    expect((await sandbox.transferSubtitle({ candidateId: 1 })).status).toBe("failed");

    await sandbox.primeSubtitleSnapshot("Show", makeProvider({ candidates: [{ id: 2, title: "B", lang: "简" }], filesById: { 2: [] } }));
    expect((await sandbox.transferSubtitle({ candidateId: 2 })).status).toBe("failed");

    await sandbox.primeSubtitleSnapshot(
      "Show",
      makeProvider({
        candidates: [{ id: 3, title: "C", lang: "简" }],
        filesById: { 3: [{ filename: "bad.zip", url: "https://assrt.test/bad.zip" }] },
      }),
    );
    const bad = await sandbox.transferSubtitle({ candidateId: 3 });
    expect(bad.status).toBe("failed");
    expect(bad.error).toContain("zip corrupt");
  });

  it("registers viewSubtitleSnapshot + searchSubtitles + transferSubtitle and omits obsolete renameSubtitle", () => {
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
    });
    const toolsWithSub = buildSandboxToolSet(sandbox, { subtitle: true });
    expect("viewSubtitleSnapshot" in toolsWithSub).toBe(true);
    expect("searchSubtitles" in toolsWithSub).toBe(true);
    expect("transferSubtitle" in toolsWithSub).toBe(true);
    expect("renameSubtitle" in toolsWithSub).toBe(false);

    const toolsWithoutSub = buildSandboxToolSet(sandbox, { subtitle: false });
    expect("viewSubtitleSnapshot" in toolsWithoutSub).toBe(false);
    expect("searchSubtitles" in toolsWithoutSub).toBe(false);
    expect("transferSubtitle" in toolsWithoutSub).toBe(false);
    expect("renameSubtitle" in toolsWithoutSub).toBe(false);
  });

  it("searchSubtitles merges targeted season results into snapshot, dedups keywords, enforces budget, and passes season to transferSubtitle", async () => {
    const receivedDefaultSeasons: Array<number | undefined> = [];
    const { port } = makeLocalPort(async (input) => {
      receivedDefaultSeasons.push((input as { defaultSeasonNumber?: number }).defaultSeasonNumber);
      return {
        status: "succeeded",
        landedCount: input.files.length,
        deduplicatedCount: 0,
        skippedCount: 0,
        landedFilenames: input.files.map((f) => f.filename),
        episodes: ["S04E01"],
        savedSubtitles: [],
      };
    });
    const byKeyword: Record<string, AssrtCandidate[]> = {
      "行尸走肉": [
        { id: 9001, title: "行尸走肉：死亡之城 第三季 · Dead.City.S03", lang: "双语" },
      ],
      "行尸走肉 S04": [
        { id: 604672, title: "行尸走肉 第四季 · The.Walking.Dead.S04", lang: "英 简 双语" },
        { id: 9001, title: "行尸走肉：死亡之城 第三季 · Dead.City.S03", lang: "双语" },
      ],
      "行尸走肉 S07": [
        { id: 644549, title: "行尸走肉 第七季 · The.Walking.Dead.S07", lang: "英 简 双语" },
      ],
    };
    const searchSpy = vi.fn(async (kw: string) => ({
      candidates: byKeyword[kw] ?? [],
      rateLimited: false,
    }));
    const assrt: AssrtProviderPort = {
      search: async (kw) => (await searchSpy(kw)).candidates,
      searchWithMeta: searchSpy,
      detail: async (id) =>
        id === 604672 ? [{ filename: "E01.srt", url: "https://assrt.test/604672-1.srt" }] : [],
    };
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
      subtitleSearchBudget: 2,
    });

    await sandbox.primeSubtitleSnapshot("行尸走肉", assrt);
    expect(sandbox.viewSubtitleSnapshot().candidateCount).toBe(1);

    // Repeating already-primed bare title hits dedup and does NOT consume budget.
    const dup = await sandbox.searchSubtitles({ keyword: "行尸走肉" });
    expect(dup.status).toBe("cached");
    expect(dup.remainingSearches).toBe(2);

    // Targeted season search merges new candidates and unlocks transferSubtitle for them.
    const s4 = await sandbox.searchSubtitles({ keyword: "行尸走肉 S04" });
    expect(s4.status).toBe("succeeded");
    expect(s4.addedCount).toBe(1);
    expect(s4.totalSnapshotCount).toBe(2);
    expect(s4.remainingSearches).toBe(1);

    const landed = await sandbox.transferSubtitle({ candidateId: 604672, season: 4 });
    expect(landed.status).toBe("succeeded");
    expect(receivedDefaultSeasons).toEqual([4]);

    // Second search uses remaining budget; third search returns budget_exhausted without calling provider.
    const s7 = await sandbox.searchSubtitles({ keyword: "行尸走肉 S07" });
    expect(s7.status).toBe("succeeded");
    expect(s7.remainingSearches).toBe(0);

    const exhausted = await sandbox.searchSubtitles({ keyword: "行尸走肉 S11" });
    expect(exhausted.status).toBe("budget_exhausted");
    expect(searchSpy).toHaveBeenCalledTimes(3); // prime + S04 + S07
  });

  it("surfaces rate_limited cleanly from searchSubtitles and transferSubtitle", async () => {
    const { port } = makeLocalPort();
    const assrt: AssrtProviderPort = {
      search: async () => [],
      searchWithMeta: async (kw) =>
        kw === "Show"
          ? { candidates: [{ id: 10, title: "Show S01", lang: "简" }], rateLimited: false }
          : { candidates: [], rateLimited: true },
      detail: async () => [],
      detailWithMeta: async () => ({ files: [], rateLimited: true }),
    };
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      localSubtitlePort: port,
    });
    await sandbox.primeSubtitleSnapshot("Show", assrt);

    const rlSearch = await sandbox.searchSubtitles({ keyword: "Show S02" });
    expect(rlSearch.status).toBe("rate_limited");
    expect(rlSearch.document).toContain("频率限制");

    const rlDetail = await sandbox.transferSubtitle({ candidateId: 10 });
    expect(rlDetail.status).toBe("failed");
    expect(rlDetail.error).toContain("频率限制");
  });
});
