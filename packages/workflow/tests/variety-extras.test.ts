import { describe, expect, it } from "vitest";
import {
  buildVarietyExtrasIndex,
  classifyVarietyExtraName,
  summarizeVarietyExtras,
  varietyExtraOpaqueId,
} from "../src/acquisition-v2/variety-extras.js";

const SEASON = "tmdb_tv_231620_s4";

function s4Files(): Array<{ storageId: string; fileId: string; name: string }> {
  const files: Array<{ storageId: string; fileId: string; name: string }> = [];
  let n = 0;
  const push = (name: string) => {
    n += 1;
    files.push({ storageId: "cs_quark", fileId: `f${n}`, name });
  };
  // 正片 20 条（第1–10 期上/下）
  for (let issue = 1; issue <= 10; issue += 1) {
    push(`现在就出发.第${issue}期上-4K.mkv`);
    push(`现在就出发.第${issue}期下-4K.mkv`);
  }
  // 加更 12 条（第5–10 期 × 加更/还有加更）
  for (let issue = 5; issue <= 10; issue += 1) {
    push(`现在就出发.第${issue}期加更：精彩花絮放送.mkv`);
    push(`现在就出发.第${issue}期还有加更：未播片段.mp4`);
  }
  // 花絮特辑 6 条（第5–10 期）
  for (let issue = 5; issue <= 10; issue += 1) {
    push(`现在就出发.第${issue}期花絮特辑.mp4`);
  }
  // 先导片 2 条
  push("现在就出发.先导片上.mp4");
  push("现在就出发.先导片下.mp4");
  // 非附加内容（噪音）
  push("现在就出发.第3期纯享版.mkv");
  push("现在就出发.20260920回顾特辑.mp4");
  push("现在就出发.第9期预告.mp4");
  return files;
}

describe("variety extras — classification", () => {
  it("classifies the five extra kinds and rejects main episodes / cut clips / recaps", () => {
    expect(classifyVarietyExtraName("现在就出发.第5期加更：精彩.mkv")).toEqual({
      kind: "bonus",
      issue: 5,
      part: null,
    });
    expect(classifyVarietyExtraName("现在就出发.第5期还有加更：未播.mp4")).toEqual({
      kind: "extra_bonus",
      issue: 5,
      part: null,
    });
    expect(classifyVarietyExtraName("现在就出发.第8期花絮特辑.mp4")).toEqual({
      kind: "bts",
      issue: 8,
      part: null,
    });
    expect(classifyVarietyExtraName("现在就出发.先导片上.mp4")).toEqual({
      kind: "trailer",
      issue: null,
      part: "上",
    });
    expect(classifyVarietyExtraName("现在就出发.先导片下.mp4")).toEqual({
      kind: "trailer",
      issue: null,
      part: "下",
    });
    expect(classifyVarietyExtraName("现在就出发.特别加更.mp4")).toEqual({
      kind: "special",
      issue: null,
      part: null,
    });
    // 正片 / 纯享 / 回顾 / 预告 are not extras.
    expect(classifyVarietyExtraName("现在就出发.第7期上-4K.mkv")).toBeNull();
    expect(classifyVarietyExtraName("现在就出发.第7期下-4K.mkv")).toBeNull();
    expect(classifyVarietyExtraName("现在就出发.第3期纯享版.mkv")).toBeNull();
    expect(classifyVarietyExtraName("现在就出发.20260920回顾特辑.mp4")).toBeNull();
    expect(classifyVarietyExtraName("现在就出发.第9期预告.mp4")).toBeNull();
    expect(classifyVarietyExtraName("")).toBeNull();
  });

  it("does not mistake 第N期上/下 (main) for an extra even with 加更 in the title text", () => {
    expect(classifyVarietyExtraName("现在就出发.第5期上加更彩蛋版.mkv")).toEqual({
      kind: "bonus",
      issue: 5,
      part: null,
    });
  });
});

describe("variety extras — S4 index over the 38-file share", () => {
  const files = s4Files();

  it("has 38 videos; the extras index holds exactly 20 entries (12 加更 + 6 花絮 + 2 先导)", () => {
    expect(files).toHaveLength(43); // 20 正片 + 12 加更 + 6 花絮 + 2 先导 + 3 noise clips
    const entries = buildVarietyExtrasIndex({ seasonKey: SEASON, files });
    expect(entries).toHaveLength(20);
    expect(summarizeVarietyExtras(entries)).toEqual({
      bonus: 6,
      extra_bonus: 6,
      trailer: 2,
      bts: 6,
      special: 0,
    });
    // 正片、纯享、回顾、预告 never show up.
    expect(entries.some((e) => e.displayName.includes("第7期上"))).toBe(false);
    expect(entries.some((e) => e.displayName.includes("纯享"))).toBe(false);
    expect(entries.some((e) => e.displayName.includes("回顾"))).toBe(false);
  });

  it("does NOT invent TMDB codes: without official titles every matchedCode is null", () => {
    const entries = buildVarietyExtrasIndex({ seasonKey: SEASON, files });
    expect(entries.every((e) => e.matchedCode === null)).toBe(true);
  });

  it("第5期的『加更』与『还有加更』是两条不同条目、互不覆盖", () => {
    const entries = buildVarietyExtrasIndex({ seasonKey: SEASON, files });
    const issue5 = entries.filter((e) => e.issue === 5 && (e.kind === "bonus" || e.kind === "extra_bonus"));
    expect(issue5.map((e) => e.kind).sort()).toEqual(["bonus", "extra_bonus"]);
    expect(new Set(issue5.map((e) => e.opaqueId)).size).toBe(2);
    expect(new Set(issue5.map((e) => e.sourceRef.fileId)).size).toBe(2);
  });

  it("opaque ids are stable across refreshes and unique per entry", () => {
    const a = buildVarietyExtrasIndex({ seasonKey: SEASON, files });
    const b = buildVarietyExtrasIndex({ seasonKey: SEASON, files: [...files].reverse() });
    expect(b.map((e) => e.opaqueId)).toEqual(a.map((e) => e.opaqueId));
    expect(new Set(a.map((e) => e.opaqueId)).size).toBe(a.length);
    // Same file name on a different season → different id.
    expect(
      varietyExtraOpaqueId({ seasonKey: "other", kind: "bonus", issue: 5, part: null, fileName: "x.第5期加更.mkv" }),
    ).not.toBe(varietyExtraOpaqueId({ seasonKey: SEASON, kind: "bonus", issue: 5, part: null, fileName: "x.第5期加更.mkv" }));
  });

  it("aligns to official titles only when there is exactly one match (第5–10期花絮 → E47–E51, 第7期无槽)", () => {
    const official = [
      { episodeNumber: 47, name: "第5期花絮特辑", code: "S04E47" },
      { episodeNumber: 48, name: "第6期花絮特辑", code: "S04E48" },
      { episodeNumber: 49, name: "第8期花絮特辑", code: "S04E49" },
      { episodeNumber: 50, name: "第9期花絮特辑", code: "S04E50" },
      { episodeNumber: 51, name: "第10期花絮特辑", code: "S04E51" },
    ];
    const entries = buildVarietyExtrasIndex({ seasonKey: SEASON, files, officialTitles: official });
    const bts = entries.filter((e) => e.kind === "bts");
    const byIssue = new Map(bts.map((e) => [e.issue, e.matchedCode]));
    expect(byIssue.get(5)).toBe("S04E47");
    expect(byIssue.get(6)).toBe("S04E48");
    expect(byIssue.get(8)).toBe("S04E49");
    expect(byIssue.get(9)).toBe("S04E50");
    expect(byIssue.get(10)).toBe("S04E51");
    // TMDB has no 第7期 slot → no code, still an independent entry (kept, not dropped).
    expect(byIssue.get(7)).toBeNull();
    // 加更 / 先导 do not match any official title → still null.
    expect(entries.filter((e) => e.kind === "bonus" || e.kind === "extra_bonus").every((e) => e.matchedCode === null)).toBe(true);
    expect(entries.filter((e) => e.kind === "trailer").every((e) => e.matchedCode === null)).toBe(true);
  });

  it("when TMDB later records 第7期花絮特辑 as a real slot, that entry gets matchedCode (merge target)", () => {
    const official = [
      { episodeNumber: 47, name: "第5期花絮特辑", code: "S04E47" },
      { episodeNumber: 52, name: "第7期花絮特辑", code: "S04E52" },
    ];
    const entries = buildVarietyExtrasIndex({ seasonKey: SEASON, files, officialTitles: official });
    const bts7 = entries.find((e) => e.kind === "bts" && e.issue === 7)!;
    expect(bts7.matchedCode).toBe("S04E52");
    const bts5 = entries.find((e) => e.kind === "bts" && e.issue === 5)!;
    expect(bts5.matchedCode).toBe("S04E47");
  });

  it("already-mapped baseline files are excluded from the extras index", () => {
    const baseline = new Set(["f33", "f34", "f35", "f36", "f37", "f38"]); // the 6 花絮特辑 files
    const entries = buildVarietyExtrasIndex({ seasonKey: SEASON, files, excludeFileIds: baseline });
    expect(entries.some((e) => e.kind === "bts")).toBe(false);
    expect(entries).toHaveLength(14);
  });
});
