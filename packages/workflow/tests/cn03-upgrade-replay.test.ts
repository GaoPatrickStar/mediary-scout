import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildUpgradeShortlist,
  decideEpisodeUpgrade,
  extractSharePassword,
  decidePrimaryEpisodeUpgrade,
  episodeCoverageInTitle,
  evaluateUpgradeCandidates,
  gateUpgradeTransfer,
  isLowInformationTitle,
  normalizeShareIdentity,
  type UpgradeCandidateInput,
} from "../src/acquisition-v2/upgrade-shortlist.js";
import { parseQualityFromText, serializeQualityEvidence } from "../src/media-quality.js";

/**
 * CN-03 v1.3 离线回放 — 591090ae（15:57 换源 run）的真实检索快照。
 * 快照来自生产 resource_snapshots（5 条，4167 候选），只保留 keyword/type/title/url。
 * 只回放候选，不重跑换源，不碰生产网盘。
 */

interface Snapshot {
  keyword: string;
  candidates: Array<{ type: string; title: string; url: string; password?: string }>;
}

const snapshots: Snapshot[] = JSON.parse(
  gunzipSync(readFileSync(new URL("./fixtures/cn03-fanren-591090ae.json.gz", import.meta.url))).toString("utf8"),
);

const PRIMARY = "cs_pan123_1836042824";
const SECONDARY = "cs_quark_AATVyENJkPKdQBJoZ74Atn9";
const SHARE_16FILES = "123:u9izjv-SYpOv";

const q1080 = serializeQualityEvidence(parseQualityFromText("[FSP DN] Episode 205 1080p HEVC AAC", "filename"))!;
const q4k = serializeQualityEvidence(parseQualityFromText("S01E205.2020.2160p.Bilibili.WEB-DL.SDRE.H264", "filename"))!;
const q720 = serializeQualityEvidence(parseQualityFromText("Episode 205 720p WEB-DL", "filename"))!;

function candidatesOf(index: number): UpgradeCandidateInput[] {
  return snapshots[index]!.candidates.map((c, i) => ({
    id: `c${index}_${i}`,
    type: c.type,
    title: c.title,
    url: c.url,
  }));
}

/** Read-only listing of the transferred 123 share (宅博士实测: 16 files S01E177–192 2160p). */
const SHARE_16FILES_LISTING = {
  status: "complete" as const,
  files: Array.from({ length: 16 }, (_, i) => `6-凡人修仙传 年番4 (2026)/凡人修仙传.S01E${177 + i}.2026.2160p.WEB-DL.H264.mp4`),
};

describe("CN-03 replay — 591090ae snapshot shape", () => {
  it("has the 5 real searches (3238 / 100 / 95 / 478 / 256 candidates)", () => {
    expect(snapshots.map((s) => s.candidates.length)).toEqual([3238, 100, 95, 478, 256]);
  });

  it("the 4K 205 quark share was already in the FIRST (bare-title) search at index 27", () => {
    const idx = snapshots[0]!.candidates.findIndex((c) => c.url.includes("pan.quark.cn/s/11f2052d6743"));
    expect(idx).toBe(27);
  });

  it("new-share-per-round: only round 0/1 matter; round 2 adds nothing at all", () => {
    const seen = new Map<string, Set<string>>();
    const added: Array<Record<string, number>> = [];
    for (const snapshot of snapshots) {
      const round: Record<string, number> = { "123": 0, quark: 0, magnet: 0 };
      for (const candidate of snapshot.candidates) {
        const identity = normalizeShareIdentity(candidate.url);
        if (!identity) continue;
        const bucket = seen.get(identity.brand) ?? new Set<string>();
        if (bucket.has(identity.key)) continue;
        bucket.add(identity.key);
        seen.set(identity.brand, bucket);
        round[identity.brand] = (round[identity.brand] ?? 0) + 1;
      }
      added.push(round);
    }
    expect(added[0]).toEqual({ "123": 42, quark: 3084, magnet: 90 });
    expect(added[1]).toMatchObject({ "123": 0, quark: 43 });
    expect(added[2]).toEqual({ "123": 0, quark: 0, magnet: 0 });
    expect(seen.get("123")!.size).toBe(43);
    expect(seen.get("quark")!.size).toBe(3513);
  });
});

describe("CN-03 replay — share identity / mirror merge", () => {
  it("mirror hosts and pwd/no-pwd variants collapse to one share key", () => {
    expect(normalizeShareIdentity("https://123pan.com/s/kyeA-ULO7v?pwd=VtmO")?.key).toBe("123:kyeA-ULO7v");
    expect(normalizeShareIdentity("https://123pan.com/s/kyeA-ULO7v")?.key).toBe("123:kyeA-ULO7v");
    expect(normalizeShareIdentity("https://123865.com/s/Oqtgvd-ctRdh?pwd=YSRG")?.key).toBe("123:Oqtgvd-ctRdh");
    expect(normalizeShareIdentity("https://www.123pan.cn/s/abc-def")?.key).toBe("123:abc-def");
    expect(normalizeShareIdentity("https://pan.quark.cn/s/6494adfc8358")?.key).toBe("quark:6494adfc8358");
    expect(normalizeShareIdentity("magnet:?xt=urn:btih:9E2F9F64622D4F4527F155721EF6E258905467D4")?.key).toBe(
      "magnet:9e2f9f64622d4f4527f155721ef6e258905467d4",
    );
    expect(normalizeShareIdentity("not a url")).toBeNull();
  });

  it("the 72 123 candidates collapse to 43 unique shares", () => {
    const keys = new Set<string>();
    for (const snapshot of snapshots) {
      for (const candidate of snapshot.candidates) {
        if (candidate.type !== "123") continue;
        const identity = normalizeShareIdentity(candidate.url);
        if (identity) keys.add(identity.key);
      }
    }
    expect(keys.size).toBe(43);
  });
});

describe("CN-03 replay — episode coverage + noise ranking", () => {
  it("recognises 第205集 / S01E205 / EP205 / 更新至205 as coverage and 第188集 as none", () => {
    expect(episodeCoverageInTitle("凡人修仙传 年番4 (2026) 4K ... 第205集", 205)).toBe("explicit");
    expect(episodeCoverageInTitle("凡人修仙传 (2020) S01E205 4K", 205)).toBe("explicit");
    expect(episodeCoverageInTitle("凡人修仙传 4K 更至EP205", 205)).toBe("explicit");
    expect(episodeCoverageInTitle("凡人修仙传 4K 更至205集", 205)).toBe("range");
    expect(episodeCoverageInTitle("凡人修仙传 1-205 合集", 205)).toBe("range");
    expect(episodeCoverageInTitle("凡人修仙传 年番4 4K 高码率", 205)).toBe("unknown");
    expect(episodeCoverageInTitle("凡人修仙传 年番4 (2026) WEB-4K 高码率 第188集", 205)).toBe("none");
    expect(episodeCoverageInTitle("凡人修仙传 (2020) S01E198", 205)).toBe("none");
  });

  it("a title with only 🗄 is 'low information' and previews last", () => {
    expect(isLowInformationTitle("🗄")).toBe(true);
    expect(isLowInformationTitle("凡人修仙传 4K")).toBe(false);
    // Snapshots 1–3 carry this share as a bare `🗄` (no readable title).
    const shortlist = buildUpgradeShortlist({ candidates: candidatesOf(1), episodeNumber: 205 });
    const noise = shortlist.entries.find((e) => e.lowInformation);
    expect(noise).toBeDefined();
    const firstNoiseIdx = shortlist.entries.findIndex((e) => e.lowInformation);
    const lastRankedIdx = shortlist.entries.reduce(
      (last, e, i) => (!e.lowInformation && e.coverage !== "none" ? i : last),
      -1,
    );
    expect(firstNoiseIdx).toBeGreaterThan(lastRankedIdx);
  });

  it("first search: 123 candidates have NO 205 evidence → none is transfer-eligible", () => {
    const shortlist = buildUpgradeShortlist({ candidates: candidatesOf(0), episodeNumber: 205 });
    const entries123 = shortlist.entries.filter((e) => e.brand === "123");
    expect(entries123.length).toBeGreaterThan(0);
    expect(entries123.every((e) => !e.transferEligible)).toBe(true);
    const pack = shortlist.entries.find((e) => e.shareKey === SHARE_16FILES)!;
    expect(pack.transferEligible).toBe(false);
    expect(pack.coverage).not.toBe("explicit");
  });

  it("first search: the quark 4K 205 share is explicit and survives triage", () => {
    const shortlist = buildUpgradeShortlist({ candidates: candidatesOf(0), episodeNumber: 205 });
    const target = shortlist.entries.find((e) => e.shareKey === "quark:11f2052d6743")!;
    expect(target.coverage).toBe("explicit");
    expect(target.transferEligible).toBe(true);
    expect(target.qualityHint?.toLowerCase()).toMatch(/4k|2160p/);
    expect(shortlist.mergedVariants).toBeGreaterThan(0);
  });
});

describe("CN-03 — 转存前预览闸门（执行层拦截）", () => {
  it("the 16-file share (E177–E192, no 205) is rejected with zero transfer even when picked directly", () => {
    const gate = gateUpgradeTransfer({ episodeNumber: 205, preview: SHARE_16FILES_LISTING });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe("episode_not_in_listing");
  });

  it("no preview / unavailable / partial all refuse the upgrade transfer", () => {
    expect(gateUpgradeTransfer({ episodeNumber: 205, preview: null }).reason).toBe("preview_required");
    expect(
      gateUpgradeTransfer({ episodeNumber: 205, preview: { status: "unavailable", files: [] } }).reason,
    ).toBe("preview_unavailable");
    expect(
      gateUpgradeTransfer({ episodeNumber: 205, preview: { status: "partial", files: [] } }).reason,
    ).toBe("preview_incomplete");
  });

  it("a listing that names 205 but carries no resolution in the FILE name is not enough", () => {
    const gate = gateUpgradeTransfer({
      episodeNumber: 205,
      preview: { status: "complete", files: ["凡人修仙传.S01E205.WEB-DL.mkv"] },
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe("quality_evidence_insufficient");
  });

  it("a listing with 205 + 2160p in the file name passes with filename-grade evidence", () => {
    const gate = gateUpgradeTransfer({
      episodeNumber: 205,
      preview: {
        status: "complete",
        files: ["凡人修仙传.2020.S01E205.2160p.WEB-DL.H265.mkv", "凡人修仙传.2020.S01E204.1080p.mkv"],
      },
    });
    expect(gate.allowed).toBe(true);
    expect(gate.reason).toBe("allowed");
    expect(gate.evidence?.resolution).toBe("2160p");
    expect(gate.evidence?.confidence).toBe("filename");
  });
});

describe("CN-03 — 独立评估入口（不依赖缺集 need）", () => {
  it("evaluates the obtained provider_ahead episode 205 from this run's snapshots", () => {
    const evaluations = evaluateUpgradeCandidates({
      episodeCodes: ["S01E205"],
      snapshots: [{ candidates: candidatesOf(0) }],
    });
    expect(evaluations).toHaveLength(1);
    const evaluation = evaluations[0]!;
    expect(evaluation.episodeCode).toBe("S01E205");
    expect(evaluation.episodeNumber).toBe(205);
    expect(evaluation.explicitEntries).toBeGreaterThan(0);
    expect(evaluation.previewOrder).toContain("quark:11f2052d6743");
    expect(evaluation.previewOrder).toHaveLength(4);
    expect(evaluation.previewOrder).not.toContain(SHARE_16FILES);
  });

  it("no snapshot this run → nothing evaluated (no search started)", () => {
    expect(evaluateUpgradeCandidates({ episodeCodes: ["S01E205"], snapshots: [] })).toEqual([]);
  });
});

describe("CN-03 replay — primary upgrade decision (主盘 1080p + 副盘 4K)", () => {
  const copies = [
    { storageId: PRIMARY, quality: q1080, fileStatus: "present" },
    { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
  ];

  it("no primary candidate → prefer_existing (zero transfer; playback already uses the 4K copy)", () => {
    const decision = decidePrimaryEpisodeUpgrade({
      episodeCode: "S01E205",
      primaryStorageId: PRIMARY,
      existingCopies: copies,
      candidate: null,
    });
    expect(decision.action).toBe("prefer_existing");
    expect(decision.reason).toBe("secondary_has_better_quality");
  });

  it("title-only candidate evidence (not reliable) is ignored → still prefer_existing", () => {
    const decision = decidePrimaryEpisodeUpgrade({
      episodeCode: "S01E205",
      primaryStorageId: PRIMARY,
      existingCopies: copies,
      candidate: { candidateRef: "cand_title_only", evidenceByFile: { f1: null } },
    });
    expect(decision.action).toBe("prefer_existing");
  });

  it("a later primary 4K file with reliable filename evidence → upgrade_primary", () => {
    const decision = decidePrimaryEpisodeUpgrade({
      episodeCode: "S01E205",
      primaryStorageId: PRIMARY,
      existingCopies: copies,
      candidate: { candidateRef: "cand_123_4k", evidenceByFile: { f123: q4k } },
    });
    expect(decision.action).toBe("upgrade_primary");
    expect(decision.candidateRef).toBe("cand_123_4k");
    expect(decision.evidenceByFile).toEqual({ f123: q4k });
  });

  it("re-entry after the upgrade is idempotent: primary already 4K → skip", () => {
    const decision = decidePrimaryEpisodeUpgrade({
      episodeCode: "S01E205",
      primaryStorageId: PRIMARY,
      existingCopies: [
        { storageId: PRIMARY, quality: q4k, fileStatus: "present" },
        { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
      ],
      candidate: { candidateRef: "cand_123_4k", evidenceByFile: { f123: q4k } },
    });
    expect(decision.action).toBe("skip");
    expect(decision.reason).toBe("primary_already_at_least_as_good");
  });

  it("primary candidate worse than the existing primary copy → skip", () => {
    const decision = decidePrimaryEpisodeUpgrade({
      episodeCode: "S01E205",
      primaryStorageId: PRIMARY,
      existingCopies: copies,
      candidate: { candidateRef: "cand_720p", evidenceByFile: { f: q720 } },
    });
    expect(decision.action).toBe("skip");
    expect(decision.reason).toBe("primary_already_at_least_as_good");
  });

  it("candidate better than primary but below the secondary best → skip (do not downgrade the library best)", () => {
    const decision = decidePrimaryEpisodeUpgrade({
      episodeCode: "S01E205",
      primaryStorageId: PRIMARY,
      existingCopies: [
        { storageId: PRIMARY, quality: q720, fileStatus: "present" },
        { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
      ],
      candidate: { candidateRef: "cand_1080p", evidenceByFile: { f: q1080 } },
    });
    expect(decision.action).toBe("skip");
    expect(decision.reason).toBe("candidate_not_better_than_secondary_best");
  });
});
describe("CN-03 P1-1 — 预览额度只花在主盘品牌上（123 为主盘）", () => {
  it("without primaryBrand the previewOrder floods with quark/magnet (the pre-fix behaviour)", () => {
    const evaluations = evaluateUpgradeCandidates({
      episodeCodes: ["S01E205"],
      snapshots: [{ candidates: candidatesOf(0) }],
    });
    const brands = evaluations[0]!.previewOrder.map((key) => key.split(":")[0]);
    expect(brands).not.toContain("123");
    expect(brands).toContain("quark");
  });

  it("primaryBrand=123 → previewOrder is 123-only, no quark and no magnet", () => {
    const evaluations = evaluateUpgradeCandidates({
      episodeCodes: ["S01E205"],
      snapshots: [{ candidates: candidatesOf(0) }],
      primaryBrand: "123",
    });
    const previewOrder = evaluations[0]!.previewOrder;
    expect(previewOrder).toHaveLength(4);
    expect(previewOrder.every((key) => key.startsWith("123:"))).toBe(true);
    expect(previewOrder.some((key) => key.startsWith("quark:") || key.startsWith("magnet:"))).toBe(false);
  });

  it("a quark 4K share is NEVER an upgrade candidate for a 123 primary", () => {
    const quarkOnly = [
      {
        id: "q1",
        type: "quark",
        title: "凡人修仙传 年番4 (2026) 4K Bilibili WEB-DL SDRE 2160p 高码率 第205集",
        url: "https://pan.quark.cn/s/11f2052d6743",
      },
      {
        id: "m1",
        type: "magnet",
        title: "凡人修仙传 年番4 第205集 4K",
        url: "magnet:?xt=urn:btih:9E2F9F64622D4F4527F155721EF6E258905467D4",
      },
    ];
    const shortlist = buildUpgradeShortlist({
      candidates: quarkOnly,
      episodeNumber: 205,
      primaryBrand: "123",
    });
    const previewed: string[] = [];
    const verdict = decideEpisodeUpgrade({
      episodeCode: "S01E205",
      episodeNumber: 205,
      primaryStorageId: PRIMARY,
      primaryBrand: "123",
      existingCopies: [
        { storageId: PRIMARY, quality: q1080, fileStatus: "present" },
        { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
      ],
      shortlist,
      previewFor: (shareKey) => {
        previewed.push(shareKey);
        return { status: "complete", files: ["凡人修仙传.2026.S01E205.2160p.WEB-DL.mkv"] };
      },
      previewBudget: 4,
    });
    expect(verdict.verdict).toBe("refuse");
    expect(verdict.reason).toBe("candidate_not_primary_drive");
    expect(previewed).toEqual([]);
  });

  it("on the real snapshot: with primaryBrand=123 the quark 4K share never reaches allow_upgrade", () => {
    const evaluations = evaluateUpgradeCandidates({
      episodeCodes: ["S01E205"],
      snapshots: [{ candidates: candidatesOf(0) }],
      primaryBrand: "123",
    });
    const previewed: string[] = [];
    const verdict = decideEpisodeUpgrade({
      episodeCode: "S01E205",
      episodeNumber: 205,
      primaryStorageId: PRIMARY,
      primaryBrand: "123",
      existingCopies: [
        { storageId: PRIMARY, quality: q1080, fileStatus: "present" },
        { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
      ],
      shortlist: evaluations[0]!.shortlist,
      previewFor: (shareKey) => {
        previewed.push(shareKey);
        // Even if the listing claimed a 2160p 205 file, this could not be a quark share.
        return { status: "complete", files: ["凡人修仙传.2026.S01E205.2160p.WEB-DL.mkv"] };
      },
      previewBudget: 4,
    });
    expect(previewed.every((key) => key.startsWith("123:"))).toBe(true);
    if (verdict.verdict === "allow_upgrade") {
      expect(verdict.shareKey?.startsWith("123:")).toBe(true);
    } else {
      expect(verdict.shareKey).toBeNull();
    }
  });
});

describe("CN-03 P1-2 — 提取码提取与传递", () => {
  it("reads pwd from ?pwd=, 提取码:, 密码: and the explicit payload field", () => {
    expect(extractSharePassword("https://123865.com/s/abc-def?pwd=Qiye#")).toBe("Qiye");
    expect(extractSharePassword("https://123pan.com/s/abc-def?提取码:JZMM")).toBe("JZMM");
    expect(extractSharePassword("https://123pan.com/s/abc-def 密码：Ab12")).toBe("Ab12");
    expect(extractSharePassword("https://123pan.com/s/abc-def", "ZZ99")).toBe("ZZ99");
    expect(extractSharePassword("https://123pan.com/s/abc-def")).toBeNull();
  });

  it("fixture reality: 43 unique 123 shares, 14 without pwd in URL, 31 with a payload password", () => {
    const links = new Map<string, { pwdInUrl: boolean; password: string | null }>();
    for (const snapshot of snapshots) {
      for (const candidate of snapshot.candidates) {
        if (candidate.type !== "123") continue;
        const identity = normalizeShareIdentity(candidate.url);
        if (!identity) continue;
        const entry = links.get(identity.key) ?? { pwdInUrl: false, password: null };
        entry.pwdInUrl = entry.pwdInUrl || /[?&]pwd=/i.test(candidate.url);
        entry.password =
          entry.password ?? candidate.password ?? extractSharePassword(candidate.url, null);
        links.set(identity.key, entry);
      }
    }
    expect(links.size).toBe(43);
    expect([...links.values()].filter((e) => !e.pwdInUrl)).toHaveLength(14);
    expect([...links.values()].filter((e) => e.password !== null)).toHaveLength(31);
  });
});
