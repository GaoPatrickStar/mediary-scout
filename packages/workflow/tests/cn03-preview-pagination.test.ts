import { describe, expect, it } from "vitest";
import { Pan123Client } from "../src/pan123-client.js";
import { Pan123StorageExecutor } from "../src/pan123-storage-executor.js";
import { QuarkCookieClient } from "../src/quark-cookie-client.js";
import { QuarkStorageExecutor } from "../src/quark-storage-executor.js";

/**
 * CN-03 — 预览额度必须落在「实际 HTTP 请求」上：listShareDir / listShareDetail 内部会自动
 * 翻页，一次方法调用可能是多次 HTTP 请求。预览路径用带上下限的 paged 变体；正常转存仍用
 * 无上限的完整读取。这里用真实客户端 + 假 HTTP 模拟多页目录。
 */

function pan123Page(prefix: string, count: number, next: string) {
  return JSON.stringify({
    code: 0,
    message: "ok",
    data: {
      InfoList: Array.from({ length: count }, (_, i) => ({
        FileId: 1000 + i,
        FileName: `${prefix}-${i + 1}.mkv`,
        Size: 1024,
        Etag: "e",
        Type: 0,
      })),
      Next: next,
    },
  });
}

describe("CN-03 分页封顶 — 真实 Pan123Client 多页分享目录", () => {
  function makeExecutor(options: { pages: number; withFolder?: boolean; delayMsPerRequest?: number }) {
    let httpCalls = 0;
    const client = new Pan123Client({
      token: "test-token",
      fetchImpl: async (url: string) => {
        httpCalls += 1;
        const parsed = new URL(url);
        const next = parsed.searchParams.get("next") ?? "0";
        if (options.delayMsPerRequest) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMsPerRequest));
        }
        const pageIndex = Number(next) || 0;
        const isLast = pageIndex + 1 >= options.pages;
        const items = pan123Page(`p${pageIndex}`, 2, isLast ? "-1" : String(pageIndex + 1));
        if (pageIndex === 0 && options.withFolder) {
          return {
            status: 200,
            text: JSON.stringify({
              code: 0,
              data: {
                InfoList: [{ FileId: 77, FileName: "6-凡人修仙传 年番4 (2026)", Size: 0, Etag: "", Type: 1 }],
                Next: "-1",
              },
            }),
          };
        }
        return { status: 200, text: items };
      },
    });
    const executor = new Pan123StorageExecutor({ client });
    return { executor, httpCalls: () => httpCalls };
  }

  it("仅剩 1 次请求额度：即使第一页返回下一页游标，也只发 1 个 HTTP 请求", async () => {
    const { executor, httpCalls } = makeExecutor({ pages: 5 });
    const listing = await executor.previewShare({
      url: "https://123865.com/s/kyeA-oSVbv?pwd=Qiye",
      maxRequests: 1,
    });
    expect(httpCalls()).toBe(1);
    expect(listing.requests).toBe(1);
    expect(listing.status).toBe("partial");
  });

  it("额度 1：根目录先拿到 1 个文件夹也不再进去（子目录请求同样被封顶）", async () => {
    const { executor, httpCalls } = makeExecutor({ pages: 5, withFolder: true });
    const listing = await executor.previewShare({
      url: "https://123865.com/s/kyeA-oSVbv?pwd=Qiye",
      maxRequests: 1,
    });
    expect(httpCalls()).toBe(1);
    expect(listing.requests).toBe(1);
    expect(listing.status).toBe("partial");
  });

  it("额度 2 覆盖两页根目录：requests 记的是 HTTP 请求数（2），不是方法调用数（1）", async () => {
    const { executor, httpCalls } = makeExecutor({ pages: 5 });
    const listing = await executor.previewShare({
      url: "https://123865.com/s/kyeA-oSVbv?pwd=Qiye",
      maxRequests: 2,
    });
    expect(httpCalls()).toBe(2);
    expect(listing.requests).toBe(2);
    expect(listing.status).toBe("partial");
  });

  it("截止时间已到：零 HTTP 请求", async () => {
    const { executor, httpCalls } = makeExecutor({ pages: 3 });
    const listing = await executor.previewShare({
      url: "https://123865.com/s/kyeA-oSVbv?pwd=Qiye",
      maxRequests: 4,
      deadlineAtMs: Date.now() - 1,
    });
    expect(httpCalls()).toBe(0);
    expect(listing.requests).toBe(0);
  });

  it("第一页返回后超过截止时间：不再请求第二页", async () => {
    const { executor, httpCalls } = makeExecutor({ pages: 5, delayMsPerRequest: 30 });
    const listing = await executor.previewShare({
      url: "https://123865.com/s/kyeA-oSVbv?pwd=Qiye",
      maxRequests: 8,
      deadlineAtMs: Date.now() + 10,
    });
    expect(httpCalls()).toBe(1);
    expect(listing.requests).toBe(1);
    expect(listing.status).toBe("partial");
  });

  it("正常转存读取（无上限 listShareDir）仍会翻完所有页", async () => {
    const { executor, httpCalls } = makeExecutor({ pages: 5 });
    // Access the underlying client through a fresh one to assert full listing.
    const client = new Pan123Client({
      token: "test-token",
      fetchImpl: async (url: string) => {
        const parsed = new URL(url);
        const next = parsed.searchParams.get("next") ?? "0";
        const pageIndex = Number(next) || 0;
        const isLast = pageIndex + 1 >= 5;
        return { status: 200, text: pan123Page(`p${pageIndex}`, 2, isLast ? "-1" : String(pageIndex + 1)) };
      },
    });
    const items = await client.listShareDir({ shareKey: "kyeA-oSVbv", sharePwd: "Qiye" });
    expect(items).toHaveLength(10);
    expect(httpCalls()).toBe(0);
    void executor;
  });
});

describe("CN-03 分页封顶 — 真实 QuarkCookieClient 多页分享目录", () => {
  const PAGE = 50;
  function makeQuark(options: { delayMsPerPage?: number } = {}) {
    let detailCalls = 0;
    let tokenCalls = 0;
    const client = new QuarkCookieClient({
      cookie: "qc_test_cookie",
      listPageDelayMs: 0,
      fetchJson: async (url: string) => {
        if (url.includes("/share/sharepage/token")) {
          tokenCalls += 1;
          return { code: 0, data: { stoken: "stk-test" } };
        }
        if (url.includes("/share/sharepage/detail")) {
          detailCalls += 1;
          if (options.delayMsPerPage) {
            await new Promise((resolve) => setTimeout(resolve, options.delayMsPerPage));
          }
          const page = Number(new URL(url).searchParams.get("_page") ?? "1");
          return {
            code: 0,
            data: {
              list: Array.from({ length: PAGE }, (_, i) => ({
                fid: `fid-${page}-${i}`,
                file_name: `ep-${page}-${i}.mkv`,
                dir: false,
                size: 1024,
              })),
            },
            metadata: { _total: PAGE * 5 },
          };
        }
        return { code: 0, data: {} };
      },
    });
    const executor = new QuarkStorageExecutor({ client });
    return {
      executor,
      client,
      detailCalls: () => detailCalls,
      tokenCalls: () => tokenCalls,
    };
  }

  it("仅剩 2 次请求额度：1 次 token + 1 页详情 → 不再请求第二页", async () => {
    const { executor, detailCalls, tokenCalls } = makeQuark();
    const listing = await executor.previewShare({
      url: "https://pan.quark.cn/s/11f2052d6743",
      maxRequests: 2,
    });
    expect(tokenCalls()).toBe(1);
    expect(detailCalls()).toBe(1);
    expect(listing.requests).toBe(2);
    expect(listing.status).toBe("partial");
  });

  it("第一页返回后超过截止时间：不再请求第二页", async () => {
    const { executor, detailCalls } = makeQuark({ delayMsPerPage: 30 });
    const listing = await executor.previewShare({
      url: "https://pan.quark.cn/s/11f2052d6743",
      maxRequests: 8,
      deadlineAtMs: Date.now() + 10,
    });
    expect(detailCalls()).toBe(1);
    expect(listing.status).toBe("partial");
  });

  it("正常转存读取（无上限 listShareDetail）仍会翻完所有页", async () => {
    const { client, detailCalls } = makeQuark();
    const items = await client.listShareDetail({ pwd_id: "11f2052d6743", stoken: "stk-test" });
    expect(items).toHaveLength(PAGE * 5);
    expect(detailCalls()).toBe(5);
  });
});
