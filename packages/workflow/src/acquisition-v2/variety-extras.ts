/**
 * 综艺附加内容只读索引 (CN-01 v1.0, 仅《现在就出发》S4 个案启用)。
 *
 * 目的：把无法与 TMDB 集号逐位对应的「加更 / 还有加更 / 花絮特辑 / 先导片 / 特别加更」
 * 做成可独立展示、可点播的条目，**不冒用 TMDB 编号**：
 *  - 每个条目有稳定 opaqueId（`vx_` + 16 位十六进制，按 季/类型/期次/分段/规范文件名 哈希），
 *    重复刷新得到同一个 ID，不会重复入库；
 *  - 只有「有唯一官方集名对应」时才给出 matchedCode（供调用方合并展示），冲突不改号；
 *  - 删除/过滤正片、纯享剪辑、回顾特辑（它们不是附加内容）。
 *
 * 纯函数、无 IO；Virtual Emby 列表/详情/播放与 need 计算由调用方接入。
 */

/** Account setting holding the season keys opted in to variety-extras handling
 *  (e.g. `["tmdb_tv_231620_s4"]`). Empty/absent = feature OFF for every season
 *  (Virtual Emby extras list, placeholder-episode need suppression, etc.). */
export const VARIETY_EXTRAS_SEASONS_SETTING_KEY = "virtual_emby_variety_extras_seasons";

/** Season key format shared by the setting and the Virtual Emby layer. */
export function varietySeasonKey(mediaType: string, tmdbId: number, seasonNumber: number): string {
  return `tmdb_${mediaType === "anime" ? "tv" : mediaType}_${tmdbId}_s${seasonNumber}`;
}

/** Parse the opted-in season keys out of the raw setting value (tolerant, never throws). */
export function parseVarietySeasonKeys(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export type VarietyExtraKind = "bonus" | "extra_bonus" | "trailer" | "bts" | "special";

export interface VarietyExtraClassification {
  kind: VarietyExtraKind;
  issue: number | null;
  part: "上" | "下" | null;
}

export interface VarietyExtraFile {
  storageId: string;
  fileId: string;
  name: string;
  sizeBytes?: number | null;
  directoryId?: string | null;
}

export interface VarietyExtraEntry {
  opaqueId: string;
  seasonKey: string;
  issue: number | null;
  kind: VarietyExtraKind;
  part: "上" | "下" | null;
  /** 文件来源（盘 + 文件 ID），播放时由服务端解析，不暴露给外部。 */
  sourceRef: { storageId: string; fileId: string };
  displayName: string;
  /** 只有与官方集名一一对应时才填（如 E47 = 第5期花絮特辑）；否则为 null。 */
  matchedCode: string | null;
}

const IGNORED_MARKERS = /(纯享|回顾特辑|精彩回顾|预告|片花预告|cut|合集|混剪)/i;

function issueFromName(stem: string): number | null {
  const match = /第\s*([0-9０-９零一二两三四五六七八九十百]{1,4})\s*期/.exec(stem);
  if (!match?.[1]) return null;
  const digits = match[1].replace(/[０-９]/g, (ch) => String("０１２３４５６７８９".indexOf(ch)));
  if (/^\d+$/.test(digits)) {
    const value = Number(digits);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const CN: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  let total = 0;
  let current = 0;
  for (const ch of digits) {
    if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else if (CN[ch] !== undefined) {
      current = CN[ch]!;
    } else {
      return null;
    }
  }
  total += current;
  return total > 0 && total <= 999 ? total : null;
}

function partFromText(text: string): "上" | "下" | null {
  const match = /^\s*[\s._\-—:：]*?([上下])(?![映午])/.exec(text);
  if (match?.[1]) return match[1] as "上" | "下";
  if (/(^|[\s._\-—:：])上\s*$/.test(text.trim())) return "上";
  if (/(^|[\s._\-—:：])下\s*$/.test(text.trim())) return "下";
  return null;
}

/**
 * 分类一个文件名是不是「附加内容」。正片（`第N期上/下`，无附加标记）、纯享、回顾、预告返回 null。
 * 规则只针对综艺命名（第N期 / 先导片 / 加更 / 花絮特辑 / 特别加更），不猜测集号。
 */
export function classifyVarietyExtraName(fileName: string | undefined): VarietyExtraClassification | null {
  if (!fileName) return null;
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  if (!stem) return null;
  if (IGNORED_MARKERS.test(stem)) return null;

  const issue = issueFromName(stem);

  if (/先导片?/.test(stem)) {
    const after = stem.slice(stem.search(/先导片?/) + 2);
    return { kind: "trailer", issue: null, part: /上/.test(after) ? "上" : /下/.test(after) ? "下" : partFromText(after) };
  }
  if (/特别加更|加更特辑|番外/.test(stem)) {
    return { kind: "special", issue, part: null };
  }
  if (/还有加更|再加更|双重加更/.test(stem)) {
    return { kind: "extra_bonus", issue, part: null };
  }
  if (/加更/.test(stem)) {
    return { kind: "bonus", issue, part: null };
  }
  if (/花絮|片花|特辑|幕后|彩蛋/.test(stem)) {
    return { kind: "bts", issue, part: null };
  }
  return null;
}

/** 稳定 opaqueId：同一季同一文件（或同类同期次）刷新后不变。 */
export function varietyExtraOpaqueId(input: {
  seasonKey: string;
  kind: VarietyExtraKind;
  issue: number | null;
  part: "上" | "下" | null;
  fileName: string;
}): string {
  const normalized = input.fileName
    .replace(/\.[A-Za-z0-9]+$/, "")
    .replace(/\s+/g, "")
    .replace(/[（(]\d+[)）]$/, "");
  const key = [input.seasonKey, input.kind, input.issue ?? "", input.part ?? "", normalized].join("|");
  // FNV-1a 64-bit (two 32-bit lanes) — deterministic, no platform crypto needed.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  const hex = (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).slice(0, 16);
  return `vx_${hex}`;
}

const KIND_ORDER: Record<VarietyExtraKind, number> = {
  trailer: 0,
  bonus: 1,
  extra_bonus: 2,
  special: 3,
  bts: 4,
};

function officialExtraKey(c: VarietyExtraClassification): string {
  const extra = c.kind === "bts" ? "花絮" : c.kind === "bonus" || c.kind === "extra_bonus" ? "加更" : c.kind;
  return `${c.issue ?? ""}|${c.part ?? ""}|${extra}`;
}

/**
 * 用官方集名（TMDB 标题）给条目找唯一对应集号。只有「官方只有一条同名标记」才返回；
 * 零条或多条都返回 null（不猜、不改号）。
 */
export function matchVarietyExtraToOfficial(
  classification: VarietyExtraClassification,
  officialTitles: readonly { episodeNumber: number; name?: string | null }[],
): number | null {
  if (classification.kind === "trailer" || classification.kind === "special") return null;
  const wanted = officialExtraKey(classification);
  const hits = officialTitles.filter((ep) => {
    if (!ep.name || !Number.isFinite(ep.episodeNumber) || ep.episodeNumber <= 0) return false;
    const official = classifyVarietyExtraName(ep.name);
    if (!official) return false;
    return officialExtraKey(official) === wanted;
  });
  if (hits.length !== 1) return null;
  return hits[0]!.episodeNumber;
}

export interface VarietyExtrasIndexInput {
  seasonKey: string;
  files: readonly VarietyExtraFile[];
  /** 已经是本周目正片 / 已入库的文件 ID（这些文件不进入附加索引）。 */
  excludeFileIds?: ReadonlySet<string>;
  /** 官方集名（TMDB 集列表），用于可选的唯一对应；不传则全部 matchedCode = null。 */
  officialTitles?: readonly { episodeNumber: number; name?: string | null; code: string }[];
}

/** 构建只读附加索引：过滤目录/非视频/正片/纯享，去重，确定性排序。 */
export function buildVarietyExtrasIndex(input: VarietyExtrasIndexInput): VarietyExtraEntry[] {
  const byId = new Map<string, VarietyExtraEntry>();
  for (const file of input.files) {
    if (input.excludeFileIds?.has(file.fileId)) continue;
    if (!/\.(mkv|mp4|ts|mov|m4v|avi|flv|wmv|webm)$/i.test(file.name)) continue;
    const classification = classifyVarietyExtraName(file.name);
    if (!classification) continue;
    const opaqueId = varietyExtraOpaqueId({
      seasonKey: input.seasonKey,
      kind: classification.kind,
      issue: classification.issue,
      part: classification.part,
      fileName: file.name,
    });
    if (byId.has(opaqueId)) continue;
    const matchedNumber =
      input.officialTitles && input.officialTitles.length > 0
        ? matchVarietyExtraToOfficial(classification, input.officialTitles)
        : null;
    const matchedCode =
      matchedNumber === null
        ? null
        : (input.officialTitles?.find((ep) => ep.episodeNumber === matchedNumber)?.code ?? null);
    byId.set(opaqueId, {
      opaqueId,
      seasonKey: input.seasonKey,
      issue: classification.issue,
      kind: classification.kind,
      part: classification.part,
      sourceRef: { storageId: file.storageId, fileId: file.fileId },
      displayName: file.name.replace(/\.[A-Za-z0-9]+$/, ""),
      matchedCode,
    });
  }
  return [...byId.values()].sort((a, b) => {
    const issueA = a.issue ?? Number.MAX_SAFE_INTEGER;
    const issueB = b.issue ?? Number.MAX_SAFE_INTEGER;
    if (issueA !== issueB) return issueA - issueB;
    if (KIND_ORDER[a.kind] !== KIND_ORDER[b.kind]) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    const partA = a.part === "上" ? 0 : a.part === "下" ? 1 : 2;
    const partB = b.part === "上" ? 0 : b.part === "下" ? 1 : 2;
    if (partA !== partB) return partA - partB;
    return a.opaqueId.localeCompare(b.opaqueId);
  });
}

/** 统计（供本季「正片/加更/先导片/花絮/特别加更」分组展示）。 */
export function summarizeVarietyExtras(entries: readonly VarietyExtraEntry[]): Record<VarietyExtraKind, number> {
  const out: Record<VarietyExtraKind, number> = { bonus: 0, extra_bonus: 0, trailer: 0, bts: 0, special: 0 };
  for (const entry of entries) out[entry.kind] += 1;
  return out;
}

/** 附加内容的显示标签："加更｜第05期" / "花絮特辑｜第07期" / "先导片｜上"。
 *  仅显示用，绝不是 TMDB 集号。Emby 目录和巡影网页共用同一套标签。 */
export function varietyExtraDisplayLabel(entry: Pick<VarietyExtraEntry, "kind" | "issue" | "part">): string {
  const issue = entry.issue === null ? "" : `第${String(entry.issue).padStart(2, "0")}期`;
  switch (entry.kind) {
    case "trailer":
      return `先导片｜${entry.part ?? ""}`;
    case "bonus":
      return `加更｜${issue}`;
    case "extra_bonus":
      return `还有加更｜${issue}`;
    case "bts":
      return `花絮特辑｜${issue}`;
    case "special":
      return issue ? `特别加更｜${issue}` : "特别加更";
  }
}

/** 附加内容的显示序号（>= 1000），稳定且永不冒充官方集号；
 *  同时是该项播放进度的 key。 */
export function varietyExtraDisplayNumber(entry: Pick<VarietyExtraEntry, "kind" | "issue" | "part">): number {
  const issue = entry.issue ?? 0;
  const offset =
    entry.kind === "trailer"
      ? entry.part === "下"
        ? 2
        : 1
      : entry.kind === "bonus"
        ? 1
        : entry.kind === "extra_bonus"
          ? 2
          : entry.kind === "bts"
            ? 3
            : 4;
  return 1000 + issue * 10 + offset;
}
