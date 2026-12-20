import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  buildUpgradeShortlist,
  decidePrimaryEpisodeUpgrade,
  episodeCoverageInTitle,
  normalizeShareIdentity,
  type UpgradeCandidateInput,
} from "../src/acquisition-v2/upgrade-shortlist.js";
import { parseQualityFromText, serializeQualityEvidence } from "../src/media-quality.js";

/**
 * CN-03 v1.3 离线回放 — 591090ae（15:57 换源 run）的真实检索快照。
 * 快照来自生产 resource_snapshots（5 条，4167 个候选），只保留 keyword/type/title/url。
 * 只回放候选，不重跑换源，不碰生产网盘。
 */

interface Snapshot {
  keyword: string;
  candidates: Array<{ type: string; title: string; url: string }>;
}

const snapshots: Snapshot[] = JSON.parse(
  gunzipSync(readFileSync(new URL("./fixtures/cn03-fanren-591090ae.json.gz", import.meta.url))).toString("utf8"),
);

const PRIMARY = "cs_pan123_1836042824";
const SECONDARY = "cs_quark_AATVyENJkPKdQBJoZ74Atn9";

const q1080 = serializeQualityEvidence(parseQualityFromText("[FSP DN] Episode 205 1080p HEVC AAC", "filename"))!;
const q4k = serializeQualityEvidence(parseQualityFromText("S01E205.2020.2160p.Bilibili.WEB-DL.SDRE.H264", "filename"))!;

function candidatesOf(index: number): UpgradeCandidateInput[] {
  return snapshots[index]!.candidates.map((c, i) => ({
    id: `c${index}_${i}`,
    type: c.type,
    title: c.title,
    url: c.url,
  }));
}

describe("CN-03 replay — 591090ae snapshot shape", () => {
  it("has the 5 real searches (3238 / 100 / 95 / 478 / 256 candidates)", () => {
    expect(snapshots.map((s) => s.candidates.length)).toEqual([3238, 100, 95, 478, 256]);
  });

  it("the 4K 205 quark share was already in the FIRST (bare-title) search at index 27", () => {
    const idx = snapshots[0]!.candidates.findIndex((c) => c.url.includes("pan.quark.cn/s/11f2052d6743"));
    expect(idx).toBe(27);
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

  it("the 72 123 hits in the replay collapse to 43 unique shares", () => {
    const all123: UpgradeCandidateInput[] = [];
    snapshots.forEach((s, si) => {
      s.candidates.forEach((c, i) => {
        if (c.type === "123") all123.push({ id: `c${si}_${i}`, type: c.type, title: c.title, url: c.url });
      });
    });
    expect(all123).toHaveLength(72);
    const keys = new Set(all123.map((c) => normalizeShareIdentity(c.url)?.key).filter(Boolean));
    expect(keys.size).toBe(43);
  });
});

describe("CN-03 replay — episode coverage screening", () => {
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

  it("first search: 123 candidates have NO 205 evidence → none is transfer-eligible (kills the wasted transfer)", () => {
    const shortlist = buildUpgradeShortlist({ candidates: candidatesOf(0), episodeNumber: 205 });
    const entries123 = shortlist.entries.filter((e) => e.brand === "123");
    expect(entries123.length).toBeGreaterThan(0);
    expect(entries123.every((e) => e.coverage !== "explicit")).toBe(true);
    expect(entries123.every((e) => !e.transferEligible)).toBe(true);

    // The 123 4K pack that was actually transferred and yielded 0 usable files.
    const pack = shortlist.entries.find((e) => e.shareKey === "123:u9izjv-SYpOv")!;
    expect(pack.coverage).toBe("none");
    expect(pack.transferEligible).toBe(false);
  });

  it("first search: the quark 4K 205 share is explicit and survives triage as a transfer candidate", () => {
    const shortlist = buildUpgradeShortlist({ candidates: candidatesOf(0), episodeNumber: 205 });
    const target = shortlist.entries.find((e) => e.shareKey === "quark:11f2052d6743")!;
    expect(target.coverage).toBe("explicit");
    expect(target.transferEligible).toBe(true);
    expect(target.qualityHint?.toLowerCase()).toMatch(/4k|2160p/);
    // Mirror merge kept the original candidate ids.
    expect(target.variantIds.length).toBeGreaterThanOrEqual(1);
    expect(shortlist.mergedVariants).toBeGreaterThan(0);
  });
});

describe("CN-03 replay — primary upgrade decision (主盘 1080p + 副盘 4K)", () => {
  const copies = [
    { storageId: PRIMARY, quality: q1080, fileStatus: "present" },
    { storageId: SECONDARY, quality: q4k, fileStatus: "present" },
  ];

  it("no primary candidate → prefer_existing (zero transfer, playback already uses the 4K copy)", () => {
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
    expect(decision.reason).toBe("primary_upgrade_evidence_backed");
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
      candidate: {
        candidateRef: "cand_720p",
        evidenceByFile: { f: serializeQualityEvidence(parseQualityFromText("Episode 205 720p", "filename"))! },
      },
    });
    expect(decision.action).toBe("skip");
    expect(decision.reason).toBe("primary_already_at_least_as_good");
  });

  it("candidate better than primary but below the secondary best → skip (do not downgrade the library best)", () => {
    const decision = decidePrimaryEpisodeUpgrade({
      episodeCode: "S01E205",
      primaryStorageId: PRIMARY,
      existingCopies: [
        { storageId: PRIMARY, quality: serializeQualityEvidence(parseQualityFromText("Ep 205 720p", "filename"))! },
        { storageId: SECONDARY, quality: q4k },
      ],
      candidate: {
        candidateRef: "cand_1080p",
        evidenceByFile: { f: serializeQualityEvidence(parseQualityFromText("Ep 205 1080p", "filename"))! },
      },
    });
    expect(decision.action).toBe("skip");
    expect(decision.reason).toBe("candidate_not_better_than_secondary_best");
  });
});
