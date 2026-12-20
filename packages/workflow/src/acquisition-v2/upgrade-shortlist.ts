/**
 * CN-03 v1.3 — 连载主盘已有低画质单集的升级：候选收敛 + 预览闸门 + 升级决策（纯函数，无 IO）。
 *
 * 三件事（全部可离线回放）：
 *  1. 分享归一：同一分享的镜像域名 / 带 pwd / 不带 pwd 变体合并成一条，保留全部原始候选 id。
 *  2. 单集覆盖：标题里的 第205集 / S01E205 / EP205 / 更新至205 等 → explicit / range / unknown / none；
 *     无信息标题（如只有 `🗄`）单独标 `lowInformation` 并排到预览顺序最后。
 *  3. 转存闸门：只读预览（CN-01 的 previewShare）是升级转存的**强制前置**——
 *     完整清单不含目标集 = 未命中；未预览 / 超时 / 清单残缺 = 无法确认；两者都零升级转存。
 *  4. 升级决策：主盘已有 1080p、副盘已有 4K 时，没有主盘可信更高证据 → prefer_existing（只切默认播放源）；
 *     主盘后来出现可信 4K → upgrade_primary；主盘已是最好的 → skip（重入幂等）。
 */

import type { QualityEvidence } from "../media-quality.js";
import {
  buildQualityEvidence,
  compareReliableQuality,
  reliableQualityTier,
  serializeQualityEvidence,
} from "../media-quality.js";

export type ShareBrand = "123" | "quark" | "uc" | "magnet" | "other";

export interface ShareIdentity {
  brand: ShareBrand;
  /** 分享标识（123/quark/uc 的 path id；magnet 的 btih）。 */
  shareId: string;
  key: string;
}

const MIRROR_HOSTS_123 = [
  "123pan.com",
  "123pan.cn",
  "123865.com",
  "123684.com",
  "123912.com",
  "123pan.cc",
  "123pan.work",
];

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

/** 从 URL 或显式字段里取提取码：`?pwd=abcd` / `?密码:abcd` / `提取码:abcd` / payload.password。 */
export function extractSharePassword(
  url: string | undefined | null,
  explicit?: string | null,
): string | null {
  if (explicit && explicit.trim()) return explicit.trim();
  const raw = (url ?? "").trim();
  if (!raw) return null;
  const match = /[?&](?:pwd|password)=([A-Za-z0-9]+)/i.exec(raw) ?? /(?:提取码|密码|pwd)[:：=]\s*([A-Za-z0-9]+)/i.exec(raw);
  return match?.[1] ?? null;
}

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
    [
      `更新?至\\s*0?${n}\\s*[集话]?`,
      `更\\s*0?${n}\\s*[集话]`,
      `0?\\d{1,4}\\s*[-~～]\\s*0?${n}\\b`,
      `全\\s*0?${n}\\s*集`,
    ].join("|"),
    "i",
  );
  if (range.test(t)) return "range";

  // Any episode marker for a DIFFERENT number → not this episode.
  if (
    /(?:第\s*\d{1,4}\s*[集话])|(?:S\d{1,2}\s*E\s*\d{1,4})|(?:\bEP?\s*\d{1,4}\b)|(?:Episode\s*\d{1,4})|(?:更新?至\s*\d{1,4}\s*[集话])/i.test(
      t,
    )
  ) {
    return "none";
  }
  return "unknown";
}

/** 标题里是否没有可读信息（如只有一个 `🗄`）：这种候选的预览优先级降到最低。 */
export function isLowInformationTitle(title: string | undefined | null): boolean {
  const meaningful = (title ?? "").match(/[A-Za-z0-9\u4e00-\u9fff]/g);
  return !meaningful || meaningful.length < 2;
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
  /** 所有变体都没有可读标题（例如只有一个 `🗄`）。 */
  lowInformation: boolean;
}

export interface UpgradeShortlist {
  episodeNumber: number;
  entries: UpgradeShortlistEntry[];
  /** 合并掉的重复变体数（候选总数 − 去重后的分享数）。 */
  mergedVariants: number;
  totalCandidates: number;
  uniqueShares: number;
}

/** 候选收敛：按分享去重合并镜像 → 单集覆盖分类 → 预览优先级排序。 */
export function buildUpgradeShortlist(input: {
  candidates: readonly UpgradeCandidateInput[];
  episodeNumber: number;
  /** 主盘品牌：同覆盖度下主盘可落地的分享排前（magnet 永远最后）。 */
  primaryBrand?: ShareBrand;
}): UpgradeShortlist {
  const strength = (coverage: EpisodeCoverage, lowInfo: boolean): number =>
    coverage === "explicit" ? 4 : coverage === "range" ? 3 : coverage === "unknown" ? (lowInfo ? 1 : 2) : 0;
  const byShare = new Map<string, UpgradeShortlistEntry & { _strength: number }>();
  for (const candidate of input.candidates) {
    const identity = normalizeShareIdentity(candidate.url);
    const shareKey = identity?.key ?? `raw:${candidate.id}`;
    const coverage = episodeCoverageInTitle(candidate.title, input.episodeNumber);
    const lowInfo = isLowInformationTitle(candidate.title);
    const score = strength(coverage, lowInfo);
    const hint = candidate.title.match(/(2160p|4K|UHD|1080[pi]|720p)/i)?.[1] ?? null;
    const existing = byShare.get(shareKey);
    if (existing) {
      existing.variantIds.push(candidate.id);
      // Prefer a readable title for display even when the score ties.
      if (score === existing._strength && existing.lowInformation && !lowInfo) {
        existing.title = candidate.title;
        existing.lowInformation = false;
        existing.qualityHint = hint;
        continue;
      }
      // A titled variant always wins over a noise / `none` variant of the same share.
      if (score > existing._strength) {
        existing.coverage = coverage;
        existing.title = candidate.title;
        existing.lowInformation = lowInfo;
        existing.qualityHint = hint;
        existing.transferEligible = coverage === "explicit";
        existing.previewRequired = coverage === "unknown";
        existing._strength = score;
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
      qualityHint: hint,
      transferEligible: coverage === "explicit",
      previewRequired: coverage === "unknown",
      lowInformation: lowInfo,
      _strength: score,
    });
  }
  // Preview order: explicit → range → unknown (titled) → unknown (no info) → none.
  const rank = (e: UpgradeShortlistEntry): number =>
    e.coverage === "explicit"
      ? 0
      : e.coverage === "range"
        ? 1
        : e.coverage === "unknown"
          ? e.lowInformation
            ? 3
            : 2
          : 4;
  const brandRank = (e: UpgradeShortlistEntry): number =>
    e.brand === "magnet" ? 2 : input.primaryBrand && e.brand !== input.primaryBrand ? 1 : 0;
  const entries: UpgradeShortlistEntry[] = [...byShare.values()]
    .sort((a, b) => rank(a) - rank(b) || brandRank(a) - brandRank(b))
    .map(({ _strength: _ignored, ...entry }) => entry);
  return {
    episodeNumber: input.episodeNumber,
    entries,
    mergedVariants: input.candidates.length - byShare.size,
    totalCandidates: input.candidates.length,
    uniqueShares: byShare.size,
  };
}

// ── 转存前预览闸门 ───────────────────────────────────────────────────────────

export type UpgradePreviewStatus = "complete" | "partial" | "unavailable";

export interface UpgradePreviewListing {
  status: UpgradePreviewStatus;
  /** 只读预览到的文件名（basename 或相对路径都可）。 */
  files: readonly string[];
  /** 本次预览消耗的目录请求数（共享 8 请求预算时记账用）。 */
  requests?: number;
}

export type UpgradeTransferGateReason =
  | "allowed"
  | "preview_required"
  | "preview_unavailable"
  | "preview_incomplete"
  | "episode_not_in_listing"
  | "quality_evidence_insufficient";

export interface UpgradeTransferGateResult {
  allowed: boolean;
  reason: UpgradeTransferGateReason;
  /** 命中的文件级画质证据（仅 filename 级可信）。 */
  evidence: QualityEvidence | null;
}

/**
 * 升级转存的强制闸门（执行层拦截，不靠提示词）：
 *  - 未预览 / 预览 unavailable / partial → 无法确认，零转存；
 *  - 清单完整但没有目标集 → 未命中，零转存；
 *  - 命中的文件画质证据不可信（没有 filename 级分辨率）→ 零转存；
 *  - 只有「命中的正片 + 可信画质」才 allowed。
 */
export function gateUpgradeTransfer(input: {
  episodeNumber: number;
  preview: UpgradePreviewListing | null;
}): UpgradeTransferGateResult {
  const preview = input.preview;
  if (!preview) return { allowed: false, reason: "preview_required", evidence: null };
  if (preview.status === "unavailable") {
    return { allowed: false, reason: "preview_unavailable", evidence: null };
  }
  if (preview.status === "partial") {
    return { allowed: false, reason: "preview_incomplete", evidence: null };
  }
  let matchedFile: string | null = null;
  for (const name of preview.files) {
    const base = name.split("/").filter(Boolean).pop() ?? name;
    if (!/\.(mkv|mp4|ts|mov|m4v|avi|flv|wmv|webm)$/i.test(base)) continue;
    if (episodeCoverageInTitle(base, input.episodeNumber) !== "explicit") continue;
    // A bare `第N集` needs a resolution in the FILE name to count as credible evidence.
    const evidence = buildQualityEvidence({ originalName: base });
    if (reliableQualityTier(serializeQualityEvidence(evidence))) {
      matchedFile = base;
      return { allowed: true, reason: "allowed", evidence };
    }
    if (matchedFile === null) matchedFile = base;
  }
  if (matchedFile === null) return { allowed: false, reason: "episode_not_in_listing", evidence: null };
  return { allowed: false, reason: "quality_evidence_insufficient", evidence: null };
}

// ── 升级决策 ─────────────────────────────────────────────────────────────────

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
  return usable.reduce((best, cur) => (compareReliableQuality(cur.quality, best.quality) < 0 ? cur : best));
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
    return {
      episodeCode: input.episodeCode,
      candidateRef: null,
      evidenceByFile: {},
      action: "skip",
      reason: "no_existing_copy",
    };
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


// ── CN-03 决策（把预览闸门 + 画质比较串起来，输出明确的允许/拒绝） ─────────────

export type UpgradeVerdict = "allow_upgrade" | "refuse" | "skip";

export interface UpgradeVerdictResult {
  episodeCode: string;
  verdict: UpgradeVerdict;
  /** 对外/审计用原因码。 */
  reason:
    | "primary_upgrade_verified"
    | "episode_not_in_listing"
    | "preview_required"
    | "preview_unavailable"
    | "preview_incomplete"
    | "quality_evidence_insufficient"
    | "no_quality_improvement"
    | "candidate_not_better_than_secondary_best"
    | "no_existing_copy"
    | "no_reliable_primary_evidence"
    | "no_snapshot"
    | "candidate_not_primary_drive"
    | "preview_budget_exhausted";
  candidateRef: string | null;
  shareKey: string | null;
  evidenceByFile: Record<string, string | null>;
  /** 逐候选的闸门结果（脱敏：shareKey + reason）。 */
  attempts: Array<{ shareKey: string; gate: UpgradeTransferGateReason }>;
}

/** 供 workflow 使用的单集升级决策：短名单 → 只读预览 → 闸门 → 画质比较。 */
export function decideEpisodeUpgrade(input: {
  episodeCode: string;
  episodeNumber: number;
  primaryStorageId: string;
  /** 主盘品牌（123/quark/uc）：只有落在主盘上的分享才是升级候选；magnet 永不送预览。 */
  primaryBrand?: ShareBrand;
  existingCopies: readonly ExistingCopyView[];
  shortlist: UpgradeShortlist;
  previewFor: (shareKey: string) => UpgradePreviewListing | null;
  /** 剩余预览额度（0 = 一个都不许再预览）。 */
  previewBudget?: number;
}): UpgradeVerdictResult {
  const active = input.existingCopies.filter((c) => c.fileStatus !== "missing_on_drive");
  if (active.length === 0) {
    return {
      episodeCode: input.episodeCode,
      verdict: "skip",
      reason: "no_existing_copy",
      candidateRef: null,
      shareKey: null,
      evidenceByFile: {},
      attempts: [],
    };
  }
  const budget = Math.max(0, input.previewBudget ?? 4);
  if (budget === 0) {
    return {
      episodeCode: input.episodeCode,
      verdict: "skip",
      reason: "preview_budget_exhausted",
      candidateRef: null,
      shareKey: null,
      evidenceByFile: {},
      attempts: [],
    };
  }
  const attempts: Array<{ shareKey: string; gate: UpgradeTransferGateReason }> = [];
  let lastReason: UpgradeVerdictResult["reason"] = "no_reliable_primary_evidence";

  const coverageEntries = input.shortlist.entries.filter(
    (e) => e.coverage === "explicit" || e.coverage === "range" || e.coverage === "unknown",
  );
  const primaryEntries = coverageEntries.filter(
    (e) => e.brand !== "magnet" && (!input.primaryBrand || e.brand === input.primaryBrand),
  );
  if (primaryEntries.length === 0 && coverageEntries.length > 0) {
    // Candidates existed but none can land on the primary drive (e.g. only quark/magnet).
    return {
      episodeCode: input.episodeCode,
      verdict: "refuse",
      reason: "candidate_not_primary_drive",
      candidateRef: null,
      shareKey: null,
      evidenceByFile: {},
      attempts: [],
    };
  }
  const considered = primaryEntries.slice(0, budget);

  for (const entry of considered) {
    const preview = input.previewFor(entry.shareKey);
    const gate = gateUpgradeTransfer({ episodeNumber: input.episodeNumber, preview });
    attempts.push({ shareKey: entry.shareKey, gate: gate.reason });
    if (!gate.allowed || !gate.evidence) {
      lastReason =
        gate.reason === "allowed"
          ? "quality_evidence_insufficient"
          : (gate.reason as UpgradeVerdictResult["reason"]);
      continue;
    }
    const evidenceByFile: Record<string, string | null> = {
      [entry.shareKey]: serializeQualityEvidence(gate.evidence),
    };
    const decision = decidePrimaryEpisodeUpgrade({
      episodeCode: input.episodeCode,
      primaryStorageId: input.primaryStorageId,
      existingCopies: input.existingCopies,
      candidate: { candidateRef: entry.candidateRef, evidenceByFile },
    });
    if (decision.action === "upgrade_primary") {
      return {
        episodeCode: input.episodeCode,
        verdict: "allow_upgrade",
        reason: "primary_upgrade_verified",
        candidateRef: entry.candidateRef,
        shareKey: entry.shareKey,
        evidenceByFile,
        attempts,
      };
    }
    lastReason =
      decision.reason === "primary_already_at_least_as_good"
        ? "no_quality_improvement"
        : decision.reason === "candidate_not_better_than_secondary_best"
          ? "candidate_not_better_than_secondary_best"
          : "no_reliable_primary_evidence";
  }

  return {
    episodeCode: input.episodeCode,
    verdict: "refuse",
    reason: lastReason,
    candidateRef: null,
    shareKey: null,
    evidenceByFile: {},
    attempts,
  };
}

/** 单集候选在快照里出现的集号（用于先把「本轮完全没提到的集」过滤掉）。 */
export function episodeNumbersMentionedInTitles(titles: readonly string[]): Set<number> {
  const out = new Set<number>();
  const patterns = [
    /第\s*0?(\d{1,4})\s*[集话期]/g,
    /S\d{1,2}\s*E\s*0?(\d{1,4})/gi,
    /\bEP?\s*0?(\d{1,4})\b/gi,
    /Episode\s*0?(\d{1,4})/gi,
    /更新?至\s*0?(\d{1,4})\s*[集话]?/g,
  ];
  for (const title of titles) {
    for (const pattern of patterns) {
      for (const match of title.matchAll(pattern)) {
        const n = Number(match[1]);
        if (Number.isInteger(n) && n > 0) out.add(n);
      }
    }
  }
  return out;
}

/** 逐文件画质证据序列化（供 decision.evidenceByFile 使用）。 */
export function fileEvidenceValue(evidence: QualityEvidence | null | undefined): string | null {
  return serializeQualityEvidence(evidence);
}

// ── 本轮快照的升级评估（独立于缺集 need） ────────────────────────────────────

export interface UpgradeEvaluationResult {
  episodeCode: string;
  episodeNumber: number;
  shortlist: UpgradeShortlist;
  /** 预览优先级最高的前 N 个分享（给 previewShare 预算用）。 */
  previewOrder: string[];
  /** 标题已证实覆盖本集的候选（可进入预览闸门）。 */
  explicitEntries: number;
}

function episodeNumberFromCode(code: string): number | null {
  const match = /^S\d{1,3}E(\d{1,4})$/.exec(code.trim().toUpperCase());
  return match ? Number(match[1]) : null;
}

/**
 * CN-03 独立评估入口：对本轮已召回的候选快照，按「已有副本的单集」做收敛（不依赖 need / aired）。
 * 没有快照就直接返回空结果（不发起检索）。
 */
export function evaluateUpgradeCandidates(input: {
  episodeCodes: readonly string[];
  snapshots: readonly { candidates: readonly UpgradeCandidateInput[] }[];
  previewBudget?: number;
  /** 主盘品牌：previewOrder 只保留主盘可落地的分享（magnet / 其他盘不占预览额度）。 */
  primaryBrand?: ShareBrand;
}): UpgradeEvaluationResult[] {
  const candidates: UpgradeCandidateInput[] = [];
  for (const snapshot of input.snapshots) {
    for (const candidate of snapshot.candidates) candidates.push(candidate);
  }
  if (candidates.length === 0) return [];
  const budget = Math.max(0, input.previewBudget ?? 4);
  const out: UpgradeEvaluationResult[] = [];
  for (const code of input.episodeCodes) {
    const episodeNumber = episodeNumberFromCode(code);
    if (episodeNumber === null) continue;
    const shortlist = buildUpgradeShortlist({
      candidates,
      episodeNumber,
      ...(input.primaryBrand ? { primaryBrand: input.primaryBrand } : {}),
    });
    out.push({
      episodeCode: code,
      episodeNumber,
      shortlist,
      previewOrder: shortlist.entries
        .filter(
          (e) =>
            (e.coverage === "explicit" || e.coverage === "range" || e.coverage === "unknown") &&
            e.brand !== "magnet" &&
            (!input.primaryBrand || e.brand === input.primaryBrand),
        )
        .slice(0, budget)
        .map((e) => e.shareKey),
      explicitEntries: shortlist.entries.filter((e) => e.coverage === "explicit").length,
    });
  }
  return out;
}
