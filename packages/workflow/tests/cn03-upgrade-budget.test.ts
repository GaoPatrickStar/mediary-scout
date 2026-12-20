import { describe, expect, it } from "vitest";
import { buildUpgradeAuditEvents } from "../src/acquisition-v2/workflow-v2.js";
import { parseQualityFromText, serializeQualityEvidence } from "../src/media-quality.js";

/** CN-03 P1-2/P1-3：预览预算与普通补缺共享（不重开 4 个名额），提取码随预览传递。 */

const q1080 = serializeQualityEvidence(parseQualityFromText("S01E205.2020.1080p", "filename"))!;

type AuditEventLike = { type: string; data?: Record<string, unknown> };

function snapshot(candidates: Array<{ id: string; title: string; url: string; password?: string }>) {
  return {
    candidates: candidates.map((c) => ({
      id: c.id,
      type: "123",
      title: c.title,
      providerPayload: { url: c.url, ...(c.password ? { password: c.password } : {}) },
    })),
  };
}

function makeRequest(overrides: Record<string, unknown>) {
  return {
    upgradeEpisodes: ["S01E205"],
    upgradePrimaryStorageId: "cs_pan123",
    upgradePrimaryBrand: "123" as const,
    upgradeExistingCopies: {
      S01E205: [{ storageId: "cs_pan123", quality: q1080, fileStatus: "present" }],
    },
    ...overrides,
  } as never;
}

function decisionsOf(events: AuditEventLike[]) {
  const event = events.find((e) => e.type === "upgrade_decision");
  return (event?.data as { decisions: Array<Record<string, unknown>> } | undefined)?.decisions ?? [];
}

describe("CN-03 P1-3 — 升级预览共享普通补缺的剩余预算", () => {
  it("剩余 0 个分享 → 升级一个预览请求都不发（skip / preview_budget_exhausted）", async () => {
    let calls = 0;
    const events = await buildUpgradeAuditEvents(
      makeRequest({
        upgradePreview: async () => {
          calls += 1;
          return { status: "complete", files: ["凡人修仙传.S01E205.2160p.mkv"] };
        },
      }),
      [
        snapshot([
          { id: "a", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/aaaa-bbbb" },
        ]),
      ],
      { shares: 0, requests: 8, ms: 5000 },
    );
    expect(calls).toBe(0);
    const decisions = decisionsOf(events as unknown as AuditEventLike[]);
    expect(decisions[0]).toMatchObject({ episodeCode: "S01E205", verdict: "skip", reason: "preview_budget_exhausted" });
  });

  it("剩余 1 个分享名额 → 最多只预览 1 个分享（即使有 3 个候选）", async () => {
    const previewed: string[] = [];
    const events = await buildUpgradeAuditEvents(
      makeRequest({
        upgradePreview: async ({ url }: { url: string }) => {
          previewed.push(url);
          return { status: "complete", files: ["凡人修仙传.S01E205.2160p.mkv"], requests: 1 };
        },
      }),
      [
        snapshot([
          { id: "a", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/aa-aa" },
          { id: "b", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/bb-bb" },
          { id: "c", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/cc-cc" },
        ]),
      ],
      { shares: 1, requests: 8, ms: 5000 },
    );
    expect(previewed).toHaveLength(1);
    expect(decisionsOf(events as unknown as AuditEventLike[])).toHaveLength(1);
  });

  it("剩余 1 个请求 → 一次预览后不再发第二个", async () => {
    let calls = 0;
    await buildUpgradeAuditEvents(
      makeRequest({
        upgradePreview: async () => {
          calls += 1;
          return { status: "complete", files: ["凡人修仙传.S01E205.2160p.mkv"], requests: 1 };
        },
      }),
      [
        snapshot([
          { id: "a", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/aa-aa" },
          { id: "b", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/bb-bb" },
        ]),
      ],
      { shares: 4, requests: 1, ms: 5000 },
    );
    expect(calls).toBe(1);
  });

  it("同一分享覆盖多个目标集 → 目录结果复用，只预览一次", async () => {
    const previewed: string[] = [];
    await buildUpgradeAuditEvents(
      makeRequest({
        upgradeEpisodes: ["S01E205", "S01E206"],
        upgradeExistingCopies: {
          S01E205: [{ storageId: "cs_pan123", quality: q1080, fileStatus: "present" }],
          S01E206: [{ storageId: "cs_pan123", quality: q1080, fileStatus: "present" }],
        },
        upgradePreview: async ({ url }: { url: string }) => {
          previewed.push(url);
          return {
            status: "complete",
            files: ["凡人修仙传.S01E205.2160p.mkv", "凡人修仙传.S01E206.2160p.mkv"],
            requests: 1,
          };
        },
      }),
      [
        snapshot([
          { id: "a", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/aa-aa" },
          { id: "b", title: "凡人修仙传 年番4 4K 高码率 第206集", url: "https://123pan.com/s/aa-aa" },
        ]),
      ],
      { shares: 4, requests: 8, ms: 5000 },
    );
    expect(previewed).toHaveLength(1);
    expect(previewed[0]).toBe("https://123pan.com/s/aa-aa");
  });
});

describe("CN-03 P1-2 — 提取码随预览传递", () => {
  it("payload 里有提取码、URL 不带 pwd → 预览时带上 password", async () => {
    const seen: Array<{ url: string; password: string | undefined }> = [];
    const events = await buildUpgradeAuditEvents(
      makeRequest({
        upgradePreview: async ({ url, password }: { url: string; password?: string }) => {
          seen.push({ url, password });
          return { status: "complete", files: ["凡人修仙传.S01E205.2160p.mkv"], requests: 1 };
        },
      }),
      [
        snapshot([
          {
            id: "a",
            title: "凡人修仙传 年番4 4K 高码率 第205集",
            url: "https://123pan.com/s/aaaa-bbbb",
            password: "Qiye",
          },
        ]),
      ],
      { shares: 4, requests: 8, ms: 5000 },
    );
    expect(seen).toEqual([{ url: "https://123pan.com/s/aaaa-bbbb", password: "Qiye" }]);
    expect(decisionsOf(events as unknown as AuditEventLike[])[0]).toMatchObject({
      verdict: "allow_upgrade",
    });
  });

  it("同一分享的变体里优先选带 pwd 的那条链接", async () => {
    const seen: Array<{ url: string; password: string | undefined }> = [];
    await buildUpgradeAuditEvents(
      makeRequest({
        upgradePreview: async ({ url, password }: { url: string; password?: string }) => {
          seen.push({ url, password });
          return { status: "complete", files: ["凡人修仙传.S01E205.2160p.mkv"], requests: 1 };
        },
      }),
      [
        snapshot([
          { id: "a", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123865.com/s/aaaa-bbbb" },
          {
            id: "b",
            title: "凡人修仙传 年番4 4K 高码率 第205集",
            url: "https://123865.com/s/aaaa-bbbb?pwd=Qiye#",
            password: "Qiye",
          },
        ]),
      ],
      { shares: 4, requests: 8, ms: 5000 },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toContain("pwd=Qiye");
    expect(seen[0]!.password).toBe("Qiye");
  });
});

describe("CN-03 P1-3 补强 — 请求数与剩余时间在执行层封顶", () => {
  it("剩余时间为 0 → 一个预览请求都不发（skip / preview_budget_exhausted）", async () => {
    let calls = 0;
    const events = await buildUpgradeAuditEvents(
      makeRequest({
        upgradePreview: async () => {
          calls += 1;
          return { status: "complete", files: ["凡人修仙传.S01E205.2160p.mkv"], requests: 1 };
        },
      }),
      [
        snapshot([
          { id: "a", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/aaaa-bbbb" },
        ]),
      ],
      { shares: 4, requests: 8, ms: 0 },
    );
    expect(calls).toBe(0);
    expect(decisionsOf(events as unknown as AuditEventLike[])[0]).toMatchObject({
      verdict: "skip",
      reason: "preview_budget_exhausted",
    });
  });

  it("剩余请求额度会传给执行器（maxRequests）且后续分享不再发请求", async () => {
    const seen: Array<{ url: string; maxRequests: number | undefined }> = [];
    await buildUpgradeAuditEvents(
      makeRequest({
        upgradePreview: async ({ url, maxRequests }: { url: string; maxRequests?: number }) => {
          seen.push({ url, maxRequests });
          return { status: "partial", files: [], requests: 1 };
        },
      }),
      [
        snapshot([
          { id: "a", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/aa-aa" },
          { id: "b", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/bb-bb" },
        ]),
      ],
      { shares: 4, requests: 1, ms: 5000 },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.maxRequests).toBe(1);
  });

  it("预览过程中耗尽时间 → 停止后续请求，不阻塞", async () => {
    let calls = 0;
    const started = Date.now();
    const events = await buildUpgradeAuditEvents(
      makeRequest({
        upgradePreview: ({ url }: { url: string }) => {
          calls += 1;
          // The second share would hang forever; the deadline must cut it off.
          if (url.includes("bb-bb")) return new Promise(() => {});
          return new Promise((resolve) => {
            setTimeout(() => resolve({ status: "partial", files: [], requests: 1 }), 5);
          });
        },
      }),
      [
        snapshot([
          { id: "a", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/aa-aa" },
          { id: "b", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/bb-bb" },
          { id: "c", title: "凡人修仙传 年番4 4K 高码率 第205集", url: "https://123pan.com/s/cc-cc" },
        ]),
      ],
      { shares: 4, requests: 8, ms: 80 },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2000);
    // The hanging share is cut off at the deadline; the third share is never requested.
    expect(calls).toBe(2);
    expect(decisionsOf(events as unknown as AuditEventLike[])).toHaveLength(1);
  });

  it("底层 123 执行器：仅剩 1 次请求 + 多层目录 → 实际只发 1 次 listShareDir", async () => {
    const { Pan123StorageExecutor } = await import("../src/pan123-storage-executor.js");
    const calls: Array<Record<string, unknown>> = [];
    const client = {
      listShareDir: async (input: Record<string, unknown>) => {
        calls.push(input);
        return [
          { id: "f1", name: "6-凡人修仙传 年番4 (2026)", size: 0, etag: "", isFolder: true },
          { id: "f2", name: "花絮", size: 0, etag: "", isFolder: true },
        ];
      },
    };
    const executor = new Pan123StorageExecutor({
      client: client as unknown as never,
    });
    const listing = await executor.previewShare({
      url: "https://123865.com/s/kyeA-oSVbv?pwd=Qiye",
      maxRequests: 1,
    });
    expect(calls).toHaveLength(1);
    expect(listing.requests).toBe(1);
    expect(listing.status).toBe("partial");
  });

  it("底层 123 执行器：截止时间已过 → 零请求", async () => {
    const { Pan123StorageExecutor } = await import("../src/pan123-storage-executor.js");
    let calls = 0;
    const executor = new Pan123StorageExecutor({
      client: {
        listShareDir: async () => {
          calls += 1;
          return [];
        },
      } as unknown as never,
    });
    const listing = await executor.previewShare({
      url: "https://123865.com/s/kyeA-oSVbv?pwd=Qiye",
      maxRequests: 4,
      deadlineAtMs: Date.now() - 1,
    });
    expect(calls).toBe(0);
    expect(listing.requests).toBe(0);
  });
});
