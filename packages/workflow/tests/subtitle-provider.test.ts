import { afterEach, describe, expect, it } from "vitest";
import {
  AssrtRateLimitError,
  AssrtSubtitleProvider,
  resetSharedAssrtPacers,
  type AssrtClock,
  type AssrtFetchJson,
} from "../src/subtitle-provider.js";

function makeFakeClock(): { clock: AssrtClock; sleeps: number[]; nowMs: () => number } {
  let current = 1_000_000;
  const sleeps: number[] = [];
  return {
    clock: {
      now: () => current,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        current += ms;
      },
    },
    sleeps,
    nowMs: () => current,
  };
}

afterEach(() => {
  resetSharedAssrtPacers();
});

function fakeFetch(byUrl: Record<string, unknown>): AssrtFetchJson {
  return async (url: string) => {
    for (const [needle, body] of Object.entries(byUrl)) {
      if (url.includes(needle)) return body;
    }
    throw new Error(`unexpected url ${url}`);
  };
}

describe("AssrtSubtitleProvider.search", () => {
  it("maps a hit's sub.subs[] to {id,title,lang} candidates", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/search": {
          status: 0,
          sub: {
            subs: [
              { id: 713570, videoname: "Breaking.Bad.S02", native_name: "绝命毒师 第二季", lang: { desc: "英 简 双语" } },
            ],
          },
        },
      }),
    });
    const out = await provider.search("绝命毒师");
    expect(out).toEqual([{ id: 713570, title: "绝命毒师 第二季 · Breaking.Bad.S02", lang: "英 简 双语" }]);
  });

  it("returns [] when sub.subs is the empty OBJECT the API sends for no results", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({ "sub/search": { status: 0, sub: { subs: {}, result: "succeed" } } }),
    });
    expect(await provider.search("庆余年")).toEqual([]);
  });

  it("returns [] on quota-exceeded (status 30900) without throwing", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({ "sub/search": { status: 30900, errmsg: "exceeding request limits" } }),
    });
    expect(await provider.search("x")).toEqual([]);
  });

  it("returns [] when the fetch itself throws (network / timeout)", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: async () => { throw new Error("network down"); },
    });
    expect(await provider.search("x")).toEqual([]);
  });
});

describe("AssrtSubtitleProvider.detail", () => {
  it("maps sub.subs[0].filelist to {filename,url} entries", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/detail": {
          status: 0,
          sub: {
            subs: [
              {
                filename: "Breaking.Bad.S02.zip",
                url: "http://file0.assrt.net/download/713570/x.zip?api=1",
                filelist: [
                  { f: "Breaking.Bad.S02E01.ass", s: "718KB", url: "http://file0.assrt.net/onthefly/713570/-/1/x.ass?api=1" },
                  { f: "Breaking.Bad.S02E02.ass", s: "708KB", url: "http://file0.assrt.net/onthefly/713570/-/2/y.ass?api=1" },
                ],
              },
            ],
          },
        },
      }),
    });
    const out = await provider.detail(713570);
    expect(out).toEqual([
      { filename: "Breaking.Bad.S02E01.ass", url: "http://file0.assrt.net/onthefly/713570/-/1/x.ass?api=1" },
      { filename: "Breaking.Bad.S02E02.ass", url: "http://file0.assrt.net/onthefly/713570/-/2/y.ass?api=1" },
    ]);
  });

  it("falls back to the whole-package zip when filelist is absent", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/detail": {
          status: 0,
          sub: { subs: [{ filename: "pack.zip", url: "http://file0.assrt.net/download/1/pack.zip?api=1" }] },
        },
      }),
    });
    expect(await provider.detail(1)).toEqual([
      { filename: "pack.zip", url: "http://file0.assrt.net/download/1/pack.zip?api=1" },
    ]);
  });

  it("returns [] on a malformed / error detail response", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({ "sub/detail": { status: 20001, errmsg: "invalid token" } }),
    });
    expect(await provider.detail(1)).toEqual([]);
  });
});

describe("AssrtSubtitleProvider.search — community-pick evidence fields", () => {
  it("carries vote_score / release_site / upload_time when the API sends them", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/search": {
          status: 0,
          sub: {
            subs: [
              {
                id: 5, videoname: "V", native_name: "N", lang: { desc: "简" },
                vote_score: 50, release_site: "YYeTs", upload_time: "2023-05-01 12:00:00",
              },
            ],
          },
        },
      }),
    });
    const out = await provider.search("k");
    expect(out[0]).toMatchObject({ voteScore: 50, releaseSite: "YYeTs", uploadTime: "2023-05-01 12:00:00" });
  });

  it("omits the evidence keys entirely when absent (keeps the lean shape)", async () => {
    const provider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({
        "sub/search": { status: 0, sub: { subs: [{ id: 6, videoname: "V", native_name: "", lang: { desc: "" } }] } },
      }),
    });
    const out = await provider.search("k");
    expect(Object.keys(out[0]!).sort()).toEqual(["id", "lang", "title"]);
  });
});

describe("AssrtSubtitleProvider — pacing & rate-limit handling", () => {
  it("spaces consecutive requests by minIntervalMs and serializes concurrent calls on the same token", async () => {
    const { clock, sleeps } = makeFakeClock();
    const callTimes: number[] = [];
    const fetchJson: AssrtFetchJson = async () => {
      callTimes.push(clock.now());
      return { status: 0, sub: { subs: [{ id: callTimes.length, videoname: "V", native_name: "N", lang: { desc: "简" } }] } };
    };
    const p1 = new AssrtSubtitleProvider({
      token: "shared-tok",
      fetchJson,
      clock,
      minIntervalMs: 10_500,
      shareTokenPacer: true,
    });
    const p2 = new AssrtSubtitleProvider({
      token: "shared-tok",
      fetchJson,
      clock,
      minIntervalMs: 10_500,
      shareTokenPacer: true,
    });

    await Promise.all([p1.search("a"), p2.search("b")]);
    expect(callTimes).toEqual([1_000_000, 1_010_500]);
    expect(sleeps).toEqual([10_500]);
  });

  it("retries once on status 30900 / result:null / AssrtRateLimitError and succeeds on recovery", async () => {
    const { clock, sleeps } = makeFakeClock();
    let calls = 0;
    const provider = new AssrtSubtitleProvider({
      token: "T",
      clock,
      minIntervalMs: 0,
      rateLimitRetryDelaysMs: [11_000],
      fetchJson: async () => {
        calls += 1;
        if (calls === 1) return { status: 0, sub: { result: null } };
        return {
          status: 0,
          sub: { subs: [{ id: 572290, videoname: "The.Walking.Dead.S01", native_name: "行尸走肉 第一季", lang: { desc: "双语" } }] },
        };
      },
    });

    const res = await provider.searchWithMeta("行尸走肉 S01");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([11_000]);
    expect(res.rateLimited).toBe(false);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.id).toBe(572290);
  });

  it("distinguishes persistent rate limiting from genuine empty results in searchWithMeta and detailWithMeta", async () => {
    const { clock, sleeps } = makeFakeClock();
    const rateLimitedProvider = new AssrtSubtitleProvider({
      token: "T",
      clock,
      minIntervalMs: 0,
      rateLimitRetryDelaysMs: [5_000],
      fetchJson: async () => {
        throw new AssrtRateLimitError("HTTP 429", 429);
      },
    });

    const searchRes = await rateLimitedProvider.searchWithMeta("行尸走肉");
    expect(searchRes).toEqual({ candidates: [], rateLimited: true });
    const detailRes = await rateLimitedProvider.detailWithMeta(572290);
    expect(detailRes).toEqual({ files: [], rateLimited: true });
    expect(sleeps).toEqual([5_000, 5_000]);

    const emptyProvider = new AssrtSubtitleProvider({
      token: "T",
      fetchJson: fakeFetch({ "sub/search": { status: 0, sub: { subs: {}, result: "succeed" } } }),
    });
    expect(await emptyProvider.searchWithMeta("不存在的剧")).toEqual({ candidates: [], rateLimited: false });
  });
});
