/**
 * CN-02 v1.2 — 连载巡检主盘回归 (primary-drive return for backfilled episodes).
 *
 * Pure, IO-free core: backfill provenance (recorded as `drive_backfill` audit events on
 * the run that landed an episode on a NON-primary drive), the ReturnItem contract, the
 * per-season planner (quality / budget / protection gates) and the phase state machine.
 *
 * Safety doctrine: unknown never authorizes a recycle; the primary copy must be
 * persisted AND proven playable first; only the exact secondary file ids of a proven
 * backfill may be recycled; a recycle switch defaults to OFF.
 */

import {
  compareReliableQuality,
  reliableQualityTier,
} from "../media-quality.js";
import type { AuditEvent, EpisodeCopy } from "../domain.js";

/** Design budget (CN-02): at most ONE extra primary-native transfer per season per run. */
export const MAX_EXTRA_PRIMARY_TRANSFERS_PER_SEASON = 1;

export const DRIVE_BACKFILL_AUDIT_TYPE = "drive_backfill";

export type ReturnPhase =
  | "transfer"
  | "stage"
  | "land"
  | "persist"
  | "verify_playable"
  | "recycle"
  | "reconcile"
  | "done"
  | "kept_secondary";

export interface ReturnItem {
  accountId: string;
  seasonId: string;
  episodeCode: string;
  /** The run that backfilled this episode (provenance). */
  originRunId: string;
  /** Secondary drive that temporarily held the episode. */
  fromStorageId: string;
  /** Exact secondary file ids to recycle (never a whole directory). */
  fromFileIds: string[];
  /** Primary drive the episode returns to. */
  toStorageId: string;
  /** Exact primary file ids landed/verified. */
  toFileIds: string[];
  phase: ReturnPhase;
  reason: string;
  updatedAt: string;
  /** Primary-drive candidate chosen for the `transfer` phase (server-derived). All
   *  episodes covered by the SAME candidate share ONE primary-native transfer (CN-02
   *  budget: one extra transfer per season per run, not one per episode). */
  primaryCandidateId?: string;
}

/** The primary drive is the FIRST drive in the account's drive_order (`drives` is already
 *  ordered). `connectedStorageId` (the drive that claimed this run's row — a patrol row
 *  may be claimed by whichever drive holds the most episodes) is only the fallback, and
 *  the touched-drive order is the last resort (CN-02 P2-A). */
export function provenancePrimaryStorageId(input: {
  drives?: readonly { storageId: string }[];
  connectedStorageId?: string | null;
  touchedFirstStorageId?: string | null;
}): string | null {
  return input.drives?.[0]?.storageId ?? input.connectedStorageId ?? input.touchedFirstStorageId ?? null;
}

export interface BackfillProvenance {
  accountId?: string;
  seasonId: string;
  episodeCode: string;
  fromStorageId: string;
  originRunId: string;
}

/** Audit event proving the episode was landed on a secondary drive by the system. */
export function driveBackfillAuditEvent(input: {
  accountId: string;
  seasonId: string;
  episodeCode: string;
  fromStorageId: string;
  primaryStorageId: string;
  runId: string;
}): AuditEvent {
  return {
    type: DRIVE_BACKFILL_AUDIT_TYPE,
    message: `${input.episodeCode} 由副盘临时补位（主盘 ${input.primaryStorageId} 当时缺源）`,
    data: {
      accountId: input.accountId,
      seasonId: input.seasonId,
      episodeCode: input.episodeCode,
      fromStorageId: input.fromStorageId,
      primaryStorageId: input.primaryStorageId,
      runId: input.runId,
    },
  };
}

/** Backfill audit events for the copies this run persisted on NON-primary drives. */
export function backfillAuditEventsForCopies(input: {
  accountId: string;
  seasonId: string;
  primaryStorageId: string | null;
  runId: string;
  copies: readonly Pick<EpisodeCopy, "episodeCode" | "storageId" | "fileIds">[];
}): AuditEvent[] {
  const primaryStorageId = input.primaryStorageId;
  if (!primaryStorageId) return [];
  return input.copies
    .filter((copy) => copy.storageId !== primaryStorageId && copy.fileIds.length > 0)
    .map((copy) =>
      driveBackfillAuditEvent({
        accountId: input.accountId,
        seasonId: input.seasonId,
        episodeCode: copy.episodeCode,
        fromStorageId: copy.storageId,
        primaryStorageId,
        runId: input.runId,
      }),
    );
}

/** Provenance from persisted run audit events. Runs without an explicit `drive_backfill`
 *  event prove nothing — those episodes are skipped (旧数据不可证则跳过). */
export function collectBackfillProvenance(
  runs: readonly { id: string; auditEvents: readonly AuditEvent[] }[],
): BackfillProvenance[] {
  const out: BackfillProvenance[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    for (const event of run.auditEvents ?? []) {
      if (event.type !== DRIVE_BACKFILL_AUDIT_TYPE || !event.data) continue;
      const seasonId = String(event.data["seasonId"] ?? "");
      const episodeCode = String(event.data["episodeCode"] ?? "");
      const fromStorageId = String(event.data["fromStorageId"] ?? "");
      if (!seasonId || !episodeCode || !fromStorageId) continue;
      const key = `${seasonId}::${episodeCode}::${fromStorageId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const accountId = event.data["accountId"] === undefined ? undefined : String(event.data["accountId"]);
      out.push({
        seasonId,
        episodeCode,
        fromStorageId,
        originRunId: String(event.data["runId"] ?? run.id),
        ...(accountId === undefined ? {} : { accountId }),
      });
    }
  }
  return out;
}

export interface ReturnCopyRow {
  episodeCode: string;
  storageId: string;
  fileIds: readonly string[];
  quality: string | null;
  fileStatus?: string;
}

export interface SeasonReturnPlanInput {
  accountId: string;
  seasonId: string;
  primaryStorageId: string;
  now: string;
  provenance: readonly BackfillProvenance[];
  /** Current episode_copies rows for this season. */
  copies: readonly ReturnCopyRow[];
  /** Primary-drive video files this run already landed in staging (reused whole pack). */
  stagedPrimaryFiles?: readonly { episodeCode: string; fileId: string; quality?: string | null }[];
  /** Primary-drive candidates recalled THIS run (same work + season). */
  primaryCandidates?: readonly {
    candidateId: string;
    storageId: string;
    covers: readonly string[];
    quality?: string | null;
    available: boolean;
  }[];
  /** Manually pinned / protected / mid-replace episodes — never touched. */
  protectedEpisodes?: readonly string[];
  replaceInProgress?: boolean;
  /** Extra primary transfers already used for this season in this run. */
  extraTransfersUsed?: number;
  /** Existing checkpoint items (crash re-entry): keep their phase, never re-plan them. */
  existingItems?: readonly ReturnItem[];
}

export interface SeasonReturnPlan {
  items: ReturnItem[];
  extraTransfersUsed: number;
  skipped: Array<{ episodeCode: string; reason: string }>;
}

function isPresentCopy(copy: ReturnCopyRow): boolean {
  return copy.fileIds.length > 0 && copy.fileStatus !== "missing_on_drive";
}

/** Whether the primary copy's quality is proven >= the secondary copy's (unknown → NO). */
export function primaryQualityAllowsReturn(
  primaryQuality: string | null | undefined,
  secondaryQuality: string | null | undefined,
): { allowed: boolean; reason: string } {
  if (!reliableQualityTier(primaryQuality) || !reliableQualityTier(secondaryQuality)) {
    return { allowed: false, reason: "quality_unknown" };
  }
  // compareReliableQuality(a, b) < 0 when a is provably higher.
  if (compareReliableQuality(primaryQuality, secondaryQuality) > 0) {
    return { allowed: false, reason: "lower_quality" };
  }
  return { allowed: true, reason: "quality_ok" };
}

/**
 * Plan the primary-drive return for one season (CN-02). Only episodes with recorded
 * backfill provenance, still ONLY on the secondary drive, with a reachable primary
 * source (this run's staged pack first, else ONE extra primary transfer per season) and
 * a proven >= quality are planned; everything else stays on the secondary drive.
 */
export function planSeasonDriveReturn(input: SeasonReturnPlanInput): SeasonReturnPlan {
  const existing = new Map<string, ReturnItem>();
  for (const item of input.existingItems ?? []) existing.set(item.episodeCode, item);
  const protectedSet = new Set(input.protectedEpisodes ?? []);
  const copiesByEpisode = new Map<string, ReturnCopyRow[]>();
  for (const copy of input.copies) {
    const list = copiesByEpisode.get(copy.episodeCode) ?? [];
    list.push(copy);
    copiesByEpisode.set(copy.episodeCode, list);
  }
  const stagedByEpisode = new Map<string, { fileId: string; quality?: string | null }>();
  for (const staged of input.stagedPrimaryFiles ?? []) {
    if (!stagedByEpisode.has(staged.episodeCode)) stagedByEpisode.set(staged.episodeCode, staged);
  }
  const candidates = (input.primaryCandidates ?? []).filter(
    (c) => c.storageId === input.primaryStorageId && c.available,
  );

  let extraTransfersUsed = input.extraTransfersUsed ?? 0;
  /** Candidates already charged against this season's transfer budget — every episode
   *  they cover shares that ONE transfer (P2-B). */
  const chargedCandidates = new Set<string>();
  const items: ReturnItem[] = [];
  const skipped: Array<{ episodeCode: string; reason: string }> = [];
  const handled = new Set<string>();

  for (const provenance of input.provenance) {
    if (provenance.seasonId !== input.seasonId) continue;
    if (handled.has(provenance.episodeCode)) continue;
    handled.add(provenance.episodeCode);
    const code = provenance.episodeCode;
    const existingItem = existing.get(code);
    if (existingItem) {
      items.push(existingItem);
      continue;
    }
    if (input.replaceInProgress) {
      skipped.push({ episodeCode: code, reason: "replace_in_progress" });
      continue;
    }
    if (protectedSet.has(code)) {
      skipped.push({ episodeCode: code, reason: "protected_episode" });
      continue;
    }
    const episodeCopies = copiesByEpisode.get(code) ?? [];
    const secondary = episodeCopies.find(
      (c) => c.storageId === provenance.fromStorageId && isPresentCopy(c),
    );
    if (!secondary) {
      skipped.push({ episodeCode: code, reason: "not_only_secondary" });
      continue;
    }
    const primary = episodeCopies.find((c) => c.storageId === input.primaryStorageId && isPresentCopy(c));
    if (primary) {
      skipped.push({ episodeCode: code, reason: "already_on_primary" });
      continue;
    }

    const base = {
      accountId: input.accountId,
      seasonId: input.seasonId,
      episodeCode: code,
      originRunId: provenance.originRunId,
      fromStorageId: provenance.fromStorageId,
      fromFileIds: [...secondary.fileIds],
      toStorageId: input.primaryStorageId,
      toFileIds: [] as string[],
      updatedAt: input.now,
    };

    const staged = stagedByEpisode.get(code);
    if (staged) {
      const gate = primaryQualityAllowsReturn(staged.quality, secondary.quality);
      if (!gate.allowed) {
        items.push({ ...base, phase: "kept_secondary", reason: gate.reason });
        continue;
      }
      items.push({ ...base, toFileIds: [staged.fileId], phase: "stage", reason: "staged_pack_reused" });
      continue;
    }

    const candidate = candidates.find((c) => c.covers.includes(code));
    if (!candidate) {
      items.push({ ...base, phase: "kept_secondary", reason: "no_primary_source" });
      continue;
    }
    if (
      !chargedCandidates.has(candidate.candidateId) &&
      extraTransfersUsed >= MAX_EXTRA_PRIMARY_TRANSFERS_PER_SEASON
    ) {
      items.push({ ...base, phase: "kept_secondary", reason: "budget_exhausted" });
      continue;
    }
    // A candidate title is only a hint: when its quality is not reliable the gate is
    // DEFERRED to real file names after the transfer (the executor refuses to recycle
    // unless the landed file proves >= the secondary copy).
    const candidateQualityReliable =
      reliableQualityTier(candidate.quality) !== null && reliableQualityTier(secondary.quality) !== null;
    if (candidateQualityReliable) {
      const gate = primaryQualityAllowsReturn(candidate.quality, secondary.quality);
      if (!gate.allowed) {
        items.push({ ...base, phase: "kept_secondary", reason: gate.reason });
        continue;
      }
    }
    if (!chargedCandidates.has(candidate.candidateId)) {
      chargedCandidates.add(candidate.candidateId);
      extraTransfersUsed += 1;
    }
    items.push({
      ...base,
      phase: "transfer",
      reason: candidateQualityReliable ? "primary_candidate_available" : "quality_verify_after_transfer",
      primaryCandidateId: candidate.candidateId,
    });
  }

  return { items, extraTransfersUsed, skipped };
}

/** Terminal "keep the secondary copy" transition, valid from any open phase. */
export function keepReturnItemSecondary(item: ReturnItem, reason: string, now: string): ReturnItem {
  if (item.phase === "done" || item.phase === "kept_secondary") return item;
  return { ...item, phase: "kept_secondary", reason, updatedAt: now };
}

/** Audit event type for a return item's phase transition (checkpoint in workflow_runs). */
export const DRIVE_RETURN_RESULT_AUDIT_TYPE = "drive_return_result";

/** Rebuild the latest ReturnItem per episode from persisted `drive_return_result` events
 *  (crash re-entry: the planner keeps those items' phases instead of re-planning them). */
export function collectExistingReturnItems(
  runs: readonly { id: string; auditEvents: readonly AuditEvent[] }[],
  seasonId: string,
): ReturnItem[] {
  const latest = new Map<string, ReturnItem>();
  for (const run of runs) {
    for (const event of run.auditEvents ?? []) {
      if (event.type !== DRIVE_RETURN_RESULT_AUDIT_TYPE || !event.data) continue;
      const data = event.data as Record<string, unknown>;
      if (String(data["seasonId"] ?? "") !== seasonId) continue;
      const episodeCode = String(data["episodeCode"] ?? "");
      const phase = String(data["phase"] ?? "");
      const fromStorageId = String(data["fromStorageId"] ?? "");
      const toStorageId = String(data["toStorageId"] ?? "");
      if (!episodeCode || !phase || !fromStorageId || !toStorageId) continue;
      // `kept_secondary` is NOT a terminal state across runs: a failed attempt (no source,
      // budget, lower quality, playback probe) must be re-planned by the next patrol once
      // the primary drive has a source. Only mid-flight phases and `done` are resumed.
      if (phase === "kept_secondary") continue;
      const fromFileIds = Array.isArray(data["fromFileIds"]) ? data["fromFileIds"].map(String) : [];
      const toFileIds = Array.isArray(data["toFileIds"]) ? data["toFileIds"].map(String) : [];
      latest.set(episodeCode, {
        accountId: String(data["accountId"] ?? ""),
        seasonId,
        episodeCode,
        originRunId: String(data["originRunId"] ?? ""),
        fromStorageId,
        fromFileIds,
        toStorageId,
        toFileIds,
        phase: phase as ReturnPhase,
        reason: String(data["reason"] ?? ""),
        updatedAt: String(data["updatedAt"] ?? ""),
        ...(typeof data["primaryCandidateId"] === "string"
          ? { primaryCandidateId: data["primaryCandidateId"] }
          : {}),
      });
    }
  }
  return [...latest.values()];
}

export type ReturnEvent =
  | { type: "source_verified"; fileIds: string[]; quality?: string | null }
  | { type: "staged"; fileIds: string[] }
  | { type: "landed"; toFileIds: string[] }
  | { type: "persisted"; toFileIds: string[] }
  | { type: "playable_verified" }
  | { type: "playable_failed"; reason: string }
  | { type: "recycled" }
  | { type: "recycle_failed"; reason: string }
  | { type: "reconciled" }
  | { type: "aborted"; reason: string };

const NEXT_PHASE: Readonly<Record<string, { event: ReturnEvent["type"]; phase: ReturnPhase }>> = {
  transfer: { event: "source_verified", phase: "stage" },
  stage: { event: "staged", phase: "land" },
  land: { event: "landed", phase: "persist" },
  persist: { event: "persisted", phase: "verify_playable" },
  verify_playable: { event: "playable_verified", phase: "recycle" },
  recycle: { event: "recycled", phase: "reconcile" },
  reconcile: { event: "reconciled", phase: "done" },
};

/** Advance one ReturnItem through its phases. Illegal transitions throw. */
export function advanceReturnItem(item: ReturnItem, event: ReturnEvent, now: string): ReturnItem {
  if (item.phase === "done" || item.phase === "kept_secondary") {
    if (event.type === "aborted") return item;
    throw new Error(`RETURN_ITEM_CLOSED: ${item.episodeCode} is already ${item.phase}`);
  }
  if (event.type === "aborted") {
    return { ...item, phase: "kept_secondary", reason: event.reason, updatedAt: now };
  }
  if (event.type === "playable_failed" || event.type === "recycle_failed") {
    return { ...item, phase: "kept_secondary", reason: event.reason, updatedAt: now };
  }
  const expected = NEXT_PHASE[item.phase];
  if (!expected || expected.event !== event.type) {
    throw new Error(
      `RETURN_INVALID_TRANSITION: ${item.episodeCode} phase=${item.phase} cannot accept ${event.type}`,
    );
  }
  const next: ReturnItem = { ...item, phase: expected.phase, updatedAt: now };
  if (event.type === "source_verified") next.toFileIds = [...event.fileIds];
  if (event.type === "staged") next.toFileIds = [...event.fileIds];
  if (event.type === "landed" || event.type === "persisted") next.toFileIds = [...event.toFileIds];
  return next;
}

export interface RecycleGateContext {
  /** Grayscale switch — defaults OFF; nothing is recycled while false. */
  recycleEnabled: boolean;
  primaryPersisted: boolean;
  playableVerified: boolean;
}

/** Recycle is allowed ONLY when the switch is on, the primary copy is persisted AND
 *  proven playable, and there are exact secondary file ids to recycle. */
export function canRecycleReturnItem(
  item: ReturnItem,
  ctx: RecycleGateContext,
): { allowed: boolean; reason: string } {
  if (!ctx.recycleEnabled) return { allowed: false, reason: "recycle_disabled" };
  if (item.phase !== "recycle") return { allowed: false, reason: "not_verified_yet" };
  if (!ctx.primaryPersisted) return { allowed: false, reason: "primary_not_persisted" };
  if (!ctx.playableVerified) return { allowed: false, reason: "not_playable_verified" };
  if (item.fromFileIds.length === 0) return { allowed: false, reason: "no_secondary_file_ids" };
  return { allowed: true, reason: "ok" };
}
