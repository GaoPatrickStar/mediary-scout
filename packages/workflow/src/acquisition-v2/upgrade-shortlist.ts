/**
 * CN-03 v1.3 — 连载主盘已有低画质单集的升级：候选收敛 + 升级决策（纯函数，无 IO）。
 *
 * 三件事（全部离线可回放）：
 *  1. 分享去重：同一分享的镜像域名 / 带 pwd / 不带 pwd 变体合并成一条，保留原始候选 id 变体。
 *  2. 单集识别：标题里的 第205集 / S01E205 / EP205 / 更新至205 等 → explicit / range / unknown / none。
 *     只有 explicit 才能在标题层面证实覆盖；unknown（疑似合集）必须只读预览目录，不能证实则不试转。
 *  3. 升级决策：主盘已有 1080p、副盘已有 4K 时，没有主盘可信更高证据 → prefer_existing（只切默认播放源）；
 *     主盘后来出现可信 4K → upgrade_primary；主盘已是最好的 → skip（重入幂等）。
 */

import type { QualityEvidence } from "../media-quality.js";
import { compareReliableQuality, reliableQualityTier, serializeQualityEvidence } from "../media-quality.js";

export type ShareBrand = "123" | "quark" | "uc" | "magnet" | "other";

export interface ShareIdentity {
  brand: ShareBrand;
  /** 分享标识（123/quark/uc 的 path id；magnet 的 btih）。 */
  shareId: string;
  key: string;
}

const MIRROR_HOSTS_123 = ["123pan.com", "123pan.cn", "123865.com", "123684.com", "123912.com", "123pan.cc", "123pan.work"];

/** 归一化分享链接：去协议/去 pwd/合并镜像域名 → 稳定的 share key。 */
export function normalizeShareIdentity(url: string | undefined | null): ShareIdentity | null {
  const raw = (url ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("magnet:")) {
    const match = /btih:([0-9a-fA-F]{40})/i.exec(raw);
    if (!match?.[1]) return null;
    const id = match[1].toLowerCase();
    return { brand: "magnet", shareId: id, key: `magnet:${id}` };
  }
  const match = /^https?:\/\/([^/?#]+)\/s\/([A-Za-z0-9_-]+)/i.exec(raw);
  if (!match?.[2]) return null;
  const host = (match[1] ?? "").toLowerCase();
  const shareId = match[2];
  let brand: ShareBrand = "other";
  if (MIRROR_HOSTS_123.some((h) => host === h || host.endsWith(`.${h}`))) brand = "123";
  else if (host.includes("quark")) brand = "quark";
  else if (host.includes("uc.cn")) brand = "uc";
  return { brand, shareId, key: `${brand}:${shareId}` };
}

export type EpisodeCoverage = "explicit" | "range" | "unknown" | "none";

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 标题是否指名/覆盖目标集：
 *  - explicit：标题直接写这一集（`第205集` / `S01E205` / `EP205` / `Episode 205` / `- 205` 结尾）
 *  - range：`更新至205集` / `更205集` / `1-205` 这类覆盖到 205 的范围
 *  - unknown：标题没写任何集号（疑似合集/整包）→ 需只读预览证实，不能盲转
 *  - none：标题写了别的集号（如 `S01E198`）→ 明确不覆盖
 */
export function episodeCoverageInTitle(title: string, episodeNumber: number): EpisodeCoverage {
  const t = title ?? "";
  const n = escapeRe(String(episodeNumber));
  const explicit = new RegExp(
    [
      `第\\s*0?${n}\\s*[集话期]`,
      `第\\s*0?${n}\\b`,
      `S\\d{1,2}\\s*E\\s*0?${n}\\b`,
      `\\bEP?\\s*0?${n}\\b`,
      `Episode\\s*0?${n}\\b`,
      `(?<!\\d)[-–—]\\s*0?${n}\\b`,
    ].join("|"),
    "i",
  );
  if (explicit.test(t)) return "explicit";

  const range = new RegExp(
    [`更新?至\\s*0?${n}\\s*[集话]?`, `更\\s*0?${n}\\s*[集话]`, `0?\\d{1,4}\\s*[-~～]\\s*0?${n}\\b`, `全\\s*0?${n}\\s*集`].join("|"),
    "i",
  );
  if (range.test(t)) return "range";

  // Any episode marker for a DIFFERENT number → not this episode.
  if (/(?:第\s*\d{1,4}\s*[集话])|(?:S\d{1,2}\s*E\s*\d{1,4})|(?:\bEP?\s*\d{1,4}\b)|(?:Episode\s*\d{1,4})|(?:更新?至\s*\d{1,4}\s*[集话])/i.test(t)) {
    return "none";
  }
  return "unknown";
}

export interface UpgradeCandidateInput {
  id: string;
  type: string;
  title: string;
  url: string;
}

export interface UpgradeShortlistEntry {
  shareKey: string;
  brand: ShareBrand;
  candidateRef: string;
  /** 合并到同一分享的全部原始候选 id（镜像域名 / 带不带 pwd 变体）。 */
  variantIds: string[];
  title: string;
  coverage: EpisodeCoverage;
  /** 来自标题的画质标签——仅提示，永不作升级依据。 */
  qualityHint: string | null;
  /** 标题已证实覆盖本集（explicit）；否则要先只读预览目录。 */
  transferEligible: boolean;
  previewRequired: boolean;
}

export interface UpgradeShortlist {
  episodeNumber: number;
  entries: UpgradeShortlistEntry[];
  /** 合并掉的重复变体数（候选总数 − 去重后的分享数）。 */
  mergedVariants: number;
  totalCandidates: number;
  uniqueShares: number;
}

/** 候选收敛：按分享去重合并镜像 → 按单集覆盖度分类 → explicit → range → unknown 稳定排序。 */
export function buildUpgradeShortlist(input: {
  candidates: readonly UpgradeCandidateInput[];
  episodeNumber: number;
}): UpgradeShortlist {
  const byShare = new Map<string, UpgradeShortlistEntry>();
  for (const candidate of input.candidates) {
    const identity = normalizeShareIdentity(candidate.url);
    const shareKey = identity?.key ?? `raw:${candidate.id}`;
    const coverage = episodeCoverageInTitle(candidate.title, input.episodeNumber);
    const existing = byShare.get(shareKey);
    if (existing) {
      existing.variantIds.push(candidate.id);
      // Keep the strongest coverage the variants claim, and prefer a titled representative.
      if (coverage === "explicit" && existing.coverage !== "explicit") {
        existing.coverage = coverage;
        existing.title = candidate.title;
      } else if (
        (existing.coverage === "none" && coverage !== "none") ||
        (existing.coverage === "unknown" && coverage === "range")
      ) {
        existing.coverage = coverage;
      }
      continue;
    }
    byShare.set(shareKey, {
      shareKey,
      brand: identity?.brand ?? "other",
      candidateRef: candidate.id,
      variantIds: [candidate.id],
      title: candidate.title,
      coverage,
      qualityHint: candidate.title.match(/(2160p|4K|UHD|1080[pi]|720p)/i)?.[1] ?? null,
      transferEligible: coverage === "explicit",
      previewRequired: coverage === "unknown",
    });
  }
  const order: Record<EpisodeCoverage, number> = { explicit: 0, range: 1, unknown: 2, none: 3 };
  const entries = [...byShare.values()].sort((a, b) => order[a.coverage] - order[b.coverage]);
  return {
    episodeNumber: input.episodeNumber,
    entries,
    mergedVariants: input.candidates.length - byShare.size,
    totalCandidates: input.candidates.length,
    uniqueShares: byShare.size,
  };
}

export type UpgradeAction = "skip" | "prefer_existing" | "upgrade_primary";

export interface UpgradeDecision {
  episodeCode: string;
  candidateRef: string | null;
  /** 逐文件证据（fileId → qmeta 字符串 / null），只有可靠证据才参与判定。 */
  evidenceByFile: Record<string, string | null>;
  action: UpgradeAction;
  reason: string;
}

export interface ExistingCopyView {
  storageId: string;
  quality: string | null | undefined;
  fileStatus?: string;
}

function bestReliableQuality(copies: readonly ExistingCopyView[]): ExistingCopyView | null {
  const usable = copies.filter((c) => c.fileStatus !== "missing_on_drive" && reliableQualityTier(c.quality));
  if (usable.length === 0) return null;
  return usable.reduce((best, cur) =>
    compareReliableQuality(cur.quality, best.quality) < 0 ? cur : best,
  );
}

/**
 * CN-03 升级决策（内部 DTO）：主盘已有低画质、副盘已有 4K 时：
 *  - 没有主盘可信更高证据 → `prefer_existing`（只切默认播放源，零转存）；
 *  - 主盘候选逐文件证据严格优于主盘已有最佳、且不低于副盘可信最佳 → `upgrade_primary`；
 *  - 主盘已是最好的 / 证据不足 → `skip`（重入幂等）。
 */
export function decidePrimaryEpisodeUpgrade(input: {
  episodeCode: string;
  primaryStorageId: string;
  existingCopies: readonly ExistingCopyView[];
  /** 主盘候选的逐文件证据；为空表示本轮没有主盘候选（或预览未证实）。 */
  candidate?: {
    candidateRef: string;
    evidenceByFile: Readonly<Record<string, string | null>>;
  } | null;
}): UpgradeDecision {
  const active = input.existingCopies.filter((c) => c.fileStatus !== "missing_on_drive");
  if (active.length === 0) {
    return { episodeCode: input.episodeCode, candidateRef: null, evidenceByFile: {}, action: "skip", reason: "no_existing_copy" };
  }
  const primaryCopies = active.filter((c) => c.storageId === input.primaryStorageId);
  const otherCopies = active.filter((c) => c.storageId !== input.primaryStorageId);
  const primaryBest = bestReliableQuality(primaryCopies);
  const otherBest = bestReliableQuality(otherCopies);

  const secondaryIsBetter =
    primaryBest !== null &&
    otherBest !== null &&
    compareReliableQuality(otherBest.quality, primaryBest.quality) < 0;

  const candidate = input.candidate ?? null;
  const evidenceEntries = candidate ? Object.entries(candidate.evidenceByFile) : [];
  const reliableEvidence = evidenceEntries.filter(([, q]) => reliableQualityTier(q) !== null);

  if (!candidate || reliableEvidence.length === 0) {
    // 没有主盘可信证据：副盘更好只切播放源（零转存），否则不动。
    if (secondaryIsBetter) {
      return {
        episodeCode: input.episodeCode,
        candidateRef: null,
        evidenceByFile: {},
        action: "prefer_existing",
        reason: "secondary_has_better_quality",
      };
    }
    return {
      episodeCode: input.episodeCode,
      candidateRef: candidate?.candidateRef ?? null,
      evidenceByFile: candidate ? { ...candidate.evidenceByFile } : {},
      action: "skip",
      reason: "no_reliable_primary_evidence",
    };
  }

  const bestCandidateQuality = reliableEvidence
    .map(([, q]) => q)
    .reduce((best, cur) => (compareReliableQuality(cur, best) < 0 ? cur : best));

  if (primaryBest && compareReliableQuality(bestCandidateQuality, primaryBest.quality) >= 0) {
    return {
      episodeCode: input.episodeCode,
      candidateRef: candidate.candidateRef,
      evidenceByFile: { ...candidate.evidenceByFile },
      action: "skip",
      reason: "primary_already_at_least_as_good",
    };
  }
  if (otherBest && compareReliableQuality(bestCandidateQuality, otherBest.quality) > 0) {
    return {
      episodeCode: input.episodeCode,
      candidateRef: candidate.candidateRef,
      evidenceByFile: { ...candidate.evidenceByFile },
      action: "skip",
      reason: "candidate_not_better_than_secondary_best",
    };
  }
  return {
    episodeCode: input.episodeCode,
    candidateRef: candidate.candidateRef,
    evidenceByFile: { ...candidate.evidenceByFile },
    action: "upgrade_primary",
    reason: "primary_upgrade_evidence_backed",
  };
}

/** 逐文件画质证据序列化（供 decision.evidenceByFile 使用）。 */
export function fileEvidenceValue(evidence: QualityEvidence | null | undefined): string | null {
  return serializeQualityEvidence(evidence);
}
