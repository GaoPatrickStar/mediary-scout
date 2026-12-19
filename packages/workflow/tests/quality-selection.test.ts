import { describe, expect, it } from "vitest";
import {
  candidateCoverage,
  candidateCoversCode,
  candidateQualityFromTitle,
  findPendingQualityUpgrade,
  landedQualityFromFileNames,
  rankCandidates,
} from "../src/acquisition-v2/quality-selection.js";

const UNKNOWN = { encoded: null, label: null, confirmed: false, hint: 0 };

describe("quality-selection — B1 title is a HINT, never proof", () => {
  it("parses release-title quality words as an ordering hint, NEVER as confirmed evidence", () => {
    const q4k = candidateQualityFromTitle("流浪地球2.2023.2160p.WEB-DL.HDR10.H265.mkv");
    expect(q4k.confirmed).toBe(false);
    expect(q4k.label).toBe("4K HDR10 WEB-DL");
    expect(q4k.hint).toBeGreaterThan(0);
    expect(q4k.encoded).toMatch(/^qmeta:\{/);

    const q1080 = candidateQualityFromTitle("Show.S01E05.1080p.WEB-DL.mkv");
    expect(q1080.confirmed).toBe(false);
    expect(q1080.label).toBe("1080p WEB-DL");
    expect(q4k.hint).toBeGreaterThan(q1080.hint);

    // Marketing words in a title stay a hint — never proof.
    expect(candidateQualityFromTitle("Show 4K修复版 预告").confirmed).toBe(false);
  });

  it("marks bare quality tags and resolution-less titles as NO hint / unknown", () => {
    expect(candidateQualityFromTitle("4K")).toEqual(UNKNOWN);
    expect(candidateQualityFromTitle("1080p")).toEqual(UNKNOWN);
    expect(candidateQualityFromTitle("蓝光")).toEqual(UNKNOWN);
    expect(candidateQualityFromTitle("").confirmed).toBe(false);
    expect(candidateQualityFromTitle(null)).toEqual(UNKNOWN);
    // No resolution → no ordering hint either
    expect(candidateQualityFromTitle("剧名 全24集").hint).toBe(0);
    expect(candidateQualityFromTitle("Show HDR10 全集").hint).toBe(0);
  });

  it("B2: ONLY real landed file names prove quality (confirmed + reliable tier)", () => {
    const landed = landedQualityFromFileNames([
      "Show.S01E05.1080p.WEB-DL.mkv",
      "Show.S01E05.2160p.REMUX.mkv",
      "Show.S01E05.mkv",
    ]);
    expect(landed.confirmed).toBe(true);
    expect(landed.label).toContain("4K");
    // A file name with no resolution proves nothing.
    expect(landedQualityFromFileNames(["Show S01E05.mkv"]).confirmed).toBe(false);
    // A bare tag is not evidence.
    expect(landedQualityFromFileNames(["4K"]).confirmed).toBe(false);
  });
});

describe("quality-selection — B3 coverage proof is strict and season-aware", () => {
  const need = ["S01E05", "S01E06"];

  it("proves coverage from a whole-pack marker or explicit matching episode numbers", () => {
    expect(candidateCoversCode("剧名 全集", "S01E05", need)).toBe(true);
    expect(candidateCoversCode("剧名 S01E05 4K", "S01E05", need)).toBe(true);
    expect(candidateCoversCode("剧名 第5集 4K", "S01E05", need)).toBe(true);
    // Explicit other episode does NOT cover.
    expect(candidateCoversCode("剧名 S01E09 4K", "S01E05", need)).toBe(false);
  });

  it("B3: unknown coverage is NOT proof — a title with no episode info never covers", () => {
    expect(candidateCoversCode("剧名 2160p WEB-DL", "S01E05", need)).toBe(false);
    expect(candidateCoversCode("剧名 第二季 2160p WEB-DL", "S01E05", need)).toBe(false);
    expect(candidateCoversCode("", "S01E05", need)).toBe(false);
  });

  it("B3: a title naming another season never covers this season's episode", () => {
    expect(candidateCoversCode("Show 第二季 2160p WEB-DL 全集", "S01E05", need)).toBe(false);
    expect(candidateCoversCode("Show S02 2160p WEB-DL 全集", "S01E05", need)).toBe(false);
    expect(candidateCoversCode("Show Season 2 1080p COMPLETE", "S01E05", need)).toBe(false);
    // …while the right season does.
    expect(candidateCoversCode("Show 第一季 1080p 全集", "S01E05", need)).toBe(true);
  });

  it("coverage breadth: pack = whole need, explicit = matched count, season mismatch = 0, unknown = benefit of doubt (ordering only)", () => {
    expect(candidateCoverage("剧名 全集", need)).toEqual({ breadth: 2, kind: "pack" });
    expect(candidateCoverage("剧名 S01E05 2160p WEB-DL", need)).toEqual({ breadth: 1, kind: "episodes" });
    expect(candidateCoverage("剧名 S01E01-E12", need)).toEqual({ breadth: 2, kind: "episodes" });
    expect(candidateCoverage("剧名 S01E09 2160p WEB-DL", need)).toEqual({ breadth: 0, kind: "episodes" });
    expect(candidateCoverage("剧名 第二季 2160p", need)).toEqual({ breadth: 0, kind: "mismatch" });
    expect(candidateCoverage("剧名 第二季", need)).toEqual({ breadth: 0, kind: "mismatch" });
    expect(candidateCoverage("剧名", need)).toEqual({ breadth: 2, kind: "unknown" });
  });
});

describe("quality-selection — R3 deterministic first-intake ranking", () => {
  const need = ["S01E05"];

  it("A2: title hint 4K ranks ahead of title hint 1080p", () => {
    const ranked = rankCandidates(
      [
        { id: "hd", title: "剧名 1080p 全集", drive: "123" },
        { id: "uhd", title: "剧名 2160p WEB-DL 全集", drive: "123" },
      ],
      { need },
    );
    expect(ranked.map((c) => c.id)).toEqual(["uhd", "hd"]);
  });

  it("A2: hint 1080p(123) vs hint 4K(夸克) → 夸克 first (hint beats drive_order)", () => {
    const ranked = rankCandidates(
      [
        { id: "hd-123", title: "剧名 1080p WEB-DL 全集", drive: "123" },
        { id: "uhd-quark", title: "剧名 2160p WEB-DL 全集", drive: "quark" },
      ],
      { need },
    );
    expect(ranked.map((c) => c.id)).toEqual(["uhd-quark", "hd-123"]);
  });

  it("A2: both without a hint → drive_order (123 first)", () => {
    const ranked = rankCandidates(
      [
        { id: "quark", title: "剧名 全集", drive: "quark" },
        { id: "p123", title: "剧名 全集", drive: "123" },
      ],
      { need },
    );
    expect(ranked.map((c) => c.id)).toEqual(["p123", "quark"]);
  });

  it("A2: a candidate that explicitly covers another episode ranks after covering candidates (coverage first)", () => {
    const ranked = rankCandidates(
      [
        { id: "other-ep", title: "剧名 S01E09 2160p WEB-DL", drive: "quark" },
        { id: "covers", title: "剧名 1080p 全集", drive: "123" },
      ],
      { need },
    );
    expect(ranked.map((c) => c.id)).toEqual(["covers", "other-ep"]);
  });

  it("B3: a wrong-season 4K title ranks after the right-season copy", () => {
    const ranked = rankCandidates(
      [
        { id: "s2-4k", title: "剧名 第二季 2160p WEB-DL 全集", drive: "123" },
        { id: "s1-hd", title: "剧名 第一季 1080p 全集", drive: "quark" },
      ],
      { need },
    );
    expect(ranked.map((c) => c.id)).toEqual(["s1-hd", "s2-4k"]);
  });

  it("never drops a candidate and keeps the original recall order for identical keys", () => {
    const input = [
      { id: "a", title: "剧名" },
      { id: "b", title: "剧名" },
      { id: "c", title: "剧名" },
    ];
    const ranked = rankCandidates(input, { need });
    expect(ranked.map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(ranked).toHaveLength(3);
  });

  it("demotes candidates from unreachable drive brands but keeps them in the list", () => {
    const ranked = rankCandidates(
      [
        { id: "unreachable-uhd", title: "剧名 2160p WEB-DL 全集", drive: "quark" },
        { id: "reachable-hd", title: "剧名 1080p WEB-DL 全集", drive: "123" },
      ],
      { need, availableDrives: ["123"] },
    );
    expect(ranked.map((c) => c.id)).toEqual(["reachable-hd", "unreachable-uhd"]);
  });
});

describe("quality-selection — R4 pending upgrade is VERIFIED-copy only (B1/B2/B3/P1)", () => {
  const need = ["S01E05"];
  const landed = landedQualityFromFileNames(["Show.S01E05.1080p.WEB-DL.mkv"]);
  const uhdVerified = landedQualityFromFileNames(["Show.S01E05.2160p.WEB-DL.mkv"]);

  it("finds a verified higher-quality copy that already landed (real file names) covering the need", () => {
    const pending = findPendingQualityUpgrade({
      verifiedCandidates: [{ candidate: { id: "uhd", title: "Show 全集 2160p" }, quality: uhdVerified }],
      code: "S01E05",
      need,
      landed,
    });
    expect(pending?.candidate.id).toBe("uhd");
    expect(pending?.quality.label).toBe("4K WEB-DL");
  });

  it("B2: a title that CLAIMS 4K but whose real file is 720p is not an upgrade", () => {
    const actual720 = landedQualityFromFileNames(["Show.S01E05.720p.WEB-DL.mkv"]);
    const pending = findPendingQualityUpgrade({
      verifiedCandidates: [{ candidate: { id: "fake-uhd", title: "Show 全集 2160p" }, quality: actual720 }],
      code: "S01E05",
      need,
      landed,
    });
    expect(pending).toBeNull();
  });

  it("returns null when the landed quality is unknown (nothing is provably higher)", () => {
    const pending = findPendingQualityUpgrade({
      verifiedCandidates: [{ candidate: { id: "uhd", title: "Show 全集 2160p" }, quality: uhdVerified }],
      code: "S01E05",
      need,
      landed: { encoded: null, label: null, confirmed: false, hint: 0 },
    });
    expect(pending).toBeNull();
  });

  it("P1: a verified copy covering only PART of the need does not block (no mixed-quality season)", () => {
    const pending = findPendingQualityUpgrade({
      verifiedCandidates: [
        { candidate: { id: "uhd-partial", title: "Show S01E05 2160p WEB-DL" }, quality: uhdVerified },
      ],
      code: "S01E05",
      need: ["S01E05", "S01E06"],
      landed,
    });
    expect(pending).toBeNull();
  });

  it("B3: a verified copy whose title does not prove coverage never blocks", () => {
    const pending = findPendingQualityUpgrade({
      verifiedCandidates: [{ candidate: { id: "uhd", title: "Show 第二季 2160p" }, quality: uhdVerified }],
      code: "S01E05",
      need,
      landed,
    });
    expect(pending).toBeNull();
  });

  it("a verified copy that is NOT higher than the landed copy never blocks", () => {
    const same = landedQualityFromFileNames(["Show.S01E05.1080p.WEB-DL.mkv"]);
    const pending = findPendingQualityUpgrade({
      verifiedCandidates: [{ candidate: { id: "hd", title: "Show 全集 1080p" }, quality: same }],
      code: "S01E05",
      need,
      landed,
    });
    expect(pending).toBeNull();
  });
});
