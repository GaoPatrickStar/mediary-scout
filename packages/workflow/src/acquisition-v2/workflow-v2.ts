import type { AgentMemoryStore } from "../agent-memory.js";
import type { LanguageModel } from "ai";
import type { AcquisitionDriveContext, ResourceProvider, StorageExecutor } from "../ports.js";
import type { AuditEvent, ResourceSnapshot } from "../domain.js";
import {
  bindRecoveryDirectories,
  ensureSeasonAcquisitionDirectories,
  stagingCleanupUnverifiedAuditEvent,
  stagingKeptAuditEvent,
  stagingLeakAuditEvent,
  withStagingCleanup,
  type StagingCleanupUnverified,
  type StagingKeptUnmoved,
  type StagingLeak,
  type StagingRecoveryDirectories,
  type AcquisitionDirectories,
} from "./directory-lifecycle.js";
import type { DeadLinkStore } from "./dead-links.js";
import { readLandedSize } from "./landed-size.js";
import type { AgentToolEvent } from "./activity.js";
import { runAcquisitionV2, type AcquisitionV2Outcome, type RunAcquisitionV2Request, type RunAcquisitionV2Result } from "./orchestrator.js";
import type { JevJudge } from "../jev-judge.js";
import type { LocalSubtitleLandingPort } from "../local-subtitles.js";
import { syncSeasonNeed } from "./sync-need.js";
import {
  decideEpisodeUpgrade,
  evaluateUpgradeCandidates,
  extractSharePassword,
  normalizeShareIdentity,
  type ShareBrand,
  type UpgradePreviewListing,
  type UpgradeVerdictResult,
} from "./upgrade-shortlist.js";
import { SHARE_PREVIEW_BUDGET } from "./share-preview.js";
import type { ExistingCopyView } from "./upgrade-shortlist.js";
import type { SearchProfile } from "./search-profile.js";

/**
 * Phase 7c — the outer workflow orchestration (TV/anime). It is the same
 * resource-sync shape for every situation (init / ongoing / patrol): ensure the
 * directory tree (verify-or-create), sync the need (应有 vs 实有 → cross-season
 * missing), run the strong agent over the sandbox if anything is missing, then
 * reconcile by re-reading storage. Returns facts; persistence/notification is the
 * caller's (runner's) job. No live side effects beyond the injected executor.
 */
export interface V2WorkflowSeason {
  seasonNumber: number;
  /** Aired up to this episode (should-exist = E01..latestAiredEpisode). */
  latestAiredEpisode: number;
  /** TMDB placeholder positions (no title, no date) that must NOT be treated as missing
   *  (CN-01 single-season switch; empty for every other season). */
  placeholderEpisodes?: readonly number[];
}

export interface RunAcquisitionV2WorkflowRequest {
  provider: ResourceProvider;
  executor: StorageExecutor;
  model: LanguageModel;
  workflowRunId: string;
  title: { name: string; year: number; aliases: string[]; tmdbId: number };
  /** Library category parent (Movies/TV/Anime), chosen by title.type upstream. */
  categoryParentId: string;
  seasons: V2WorkflowSeason[];
  qualityPreference: string;
  /** 实有 = the DB obtained marks for this title (the agent's prior markObtained).
   *  Empty for a first acquisition; the type-3 patrol passes the DB's obtained
   *  episode codes so the need = aired − 实有 (NOT a 115 scan). */
  priorObtained?: string[];
  searchBudget?: number;
  maxSteps?: number;
  preferredLanguage?: string;
  /** TMDB origin_country of the title — when it includes CN the TV/anime prompt skips
   *  the 中文 subtitle floor (国产剧/动漫 natively Chinese-spoken). */
  originCountries?: string[];
  searchHints?: string;
  qualityGuidance?: string;
  selectionPreference?: string;
  /** The task's fine-grained search profile — enables the anime taboo-keyword
   *  validator (warnings only, never blocking). 病2b。 */
  searchProfile?: SearchProfile;
  /** The run's drive brand ("pan115" | "quark") — selects brand-specific skill. */
  storageProvider?: string;
  /** assrt token (Settings → 字幕来源). Undefined = 字幕流程不触发。 */
  assrtToken?: string;
  /** Local persistent-volume subtitle landing port (shared across all 6 drives). */
  localSubtitlePort?: LocalSubtitleLandingPort;
  /** Optional Jev candidate prefilter (see orchestrator.jevJudge). */
  jevJudge?: JevJudge;
  deadLinkStore?: DeadLinkStore;
  /** Agent memory (see orchestrator.memory). */
  memory?: { store: AgentMemoryStore; accountId: string; drive?: string };
  /** A replace_request run (see orchestrator.userRequest). Its episodes join the
   *  agent's need, and the run goes ahead even when nothing is missing. */
  userRequest?: RunAcquisitionV2Request["userRequest"];
  /** See orchestrator.protectExisting. */
  protectExisting?: RunAcquisitionV2Request["protectExisting"];
  /** See orchestrator.rejectedLookup. */
  rejectedLookup?: RunAcquisitionV2Request["rejectedLookup"];
  /** See orchestrator.linkHistory. */
  linkHistory?: RunAcquisitionV2Request["linkHistory"];
  /** Leftover staging. The orphan dir is the staging handle; season dirs are resolved
   *  under `showDirectoryId`. The agent runs even when the DB already says complete. */
  stagingRecovery?: StagingRecoveryDirectories;
  /** Web-reference tools (alternate titles, fan-season ↔ TMDB episode mapping). */
  titleResearch?: { web: { llmBaseURL?: string; llmApiKey?: string; timeoutMs?: number; limit?: number } };
  /** Ordered active drives for this account in unified multi-drive mode. */
  drives?: AcquisitionDriveContext[];
  onProgress?: (event: AgentToolEvent) => void;
  /** CN-03: already-obtained single episodes evaluated for a quality upgrade against
   *  THIS run's recalled snapshots (independent of the missing-episode need; the episode
   *  may be provider_ahead / unaired). Empty/absent = no upgrade evaluation. */
  upgradeEpisodes?: readonly string[];
  /** CN-03: existing copies per episode (primary + other drives) and the primary storage
   *  the upgrade must land on. Absent → decisions skip with `no_existing_copy`. */
  upgradeExistingCopies?: Readonly<Record<string, readonly ExistingCopyView[]>>;
  upgradePrimaryStorageId?: string;
  /** CN-03: read-only preview of one share (CN-01 previewShare). Absent → no preview is
   *  made and every candidate refuses with `preview_required`. */
  upgradePreview?: (input: {
    url: string;
    password?: string;
    episodeNumber: number;
    /** Hard cap on directory requests for this call (剩余请求额度). */
    maxRequests?: number;
    /** Absolute epoch-ms deadline for this call (剩余时间额度). */
    deadlineAtMs?: number;
  }) => Promise<UpgradePreviewListing | null>;
  /** CN-03: the primary drive's share brand — only its shares are upgrade candidates. */
  upgradePrimaryBrand?: ShareBrand;
  /** CN-03: snapshots already available for this season (no search started for them) —
   *  evaluated even when the missing-episode need is empty. */
  upgradeReusableSnapshots?: readonly { candidates: readonly { id: string; type: string; title: string; providerPayload?: Record<string, unknown> }[] }[];
}

export interface RunAcquisitionV2WorkflowResult {
  directories: AcquisitionDirectories;
  /** The missing set computed before the agent ran. */
  missingBefore: string[];
  outcome: AcquisitionV2Outcome;
  agentText: string;
  /** Re-synced from real storage after the agent: what is still missing / obtained. */
  stillMissing: string[];
  obtained: string[];
  providerAhead: string[];
  /** Real landed video files across the season dirs (best-effort, post-run); fuels
   *  the notification's true per-episode size. Absent when the read failed/empty. */
  landedFileCount?: number;
  landedBytes?: number;
  auditEvents: AuditEvent[];
  /** Pre-rename original file names observed during this run (fileId -> basename). */
  originalFileNames?: Record<string, string>;
  /** Drives on which season target directories were materialized during this run. */
  touchedTargetDrives?: RunAcquisitionV2Result["touchedTargetDrives"];
  /** Present only on a replace_request run (see orchestrator). */
  replacement?: RunAcquisitionV2Result["replacement"];
}

const EMPTY_OUTCOME: AcquisitionV2Outcome = { resourceSnapshots: [], decisions: [], transferAttempts: [] };

async function resolveAcquisitionDirectories(
  request: RunAcquisitionV2WorkflowRequest,
  multiDrive: boolean,
): Promise<AcquisitionDirectories> {
  if (request.stagingRecovery) {
    return bindRecoveryDirectories({
      ...request.stagingRecovery,
      executor: request.executor,
      seasons: request.seasons.map((season) => season.seasonNumber),
    });
  }
  if (multiDrive) {
    return {
      showDirectoryId: "",
      seasonDirectoryIds: Object.fromEntries(request.seasons.map((s) => [s.seasonNumber, ""])),
      stagingDirectoryId: "",
    };
  }
  return ensureSeasonAcquisitionDirectories({
    executor: request.executor,
    categoryParentId: request.categoryParentId,
    showName: request.title.name,
    year: request.title.year,
    tmdbId: request.title.tmdbId,
    seasons: request.seasons.map((season) => season.seasonNumber),
    workflowRunId: request.workflowRunId,
  });
}

type UpgradeSnapshotLike = {
  candidates: readonly {
    id: string;
    type: string;
    title: string;
    providerPayload?: Record<string, unknown>;
  }[];
};

/**
 * CN-03 — evaluate already-obtained episodes for a quality upgrade against the snapshots
 * available for THIS run (never a new search). Produces audit events only; no transfer.
 *
 *  - `budget` is the REMAINING CN-01 preview budget of this run (shared with need-driven
 *    previews — never a fresh 4-share allocation); 0 = no preview request at all.
 *  - Only candidates that can land on the primary drive are previewed (`primaryBrand`);
 *    magnets and other drives never consume the budget.
 *  - The preview link carries the share password (payload or `?pwd=`/`提取码:` in the URL).
 */
export async function buildUpgradeAuditEvents(
  request: RunAcquisitionV2WorkflowRequest,
  snapshots: readonly UpgradeSnapshotLike[],
  budget: { shares: number; requests: number; ms: number },
): Promise<AuditEvent[]> {
  const episodeCodes = request.upgradeEpisodes ?? [];
  if (episodeCodes.length === 0) return [];
  const mapped = snapshots.map((snapshot) => ({
    candidates: snapshot.candidates.map((candidate) => ({
      id: candidate.id,
      type: candidate.type,
      title: candidate.title,
      url: String((candidate.providerPayload as Record<string, unknown> | undefined)?.["url"] ?? ""),
      password:
        (candidate.providerPayload as Record<string, unknown> | undefined)?.["password"] === undefined
          ? null
          : String((candidate.providerPayload as Record<string, unknown>)["password"]),
    })),
  }));
  const candidates = mapped.flatMap((snapshot) => snapshot.candidates);
  if (candidates.length === 0) {
    return [
      {
        type: "upgrade_evaluation_skipped",
        message: `本轮无快照，${episodeCodes.length} 集画质升级评估跳过（不发起搜索）`,
        data: { episodes: [...episodeCodes], reason: "no_snapshot_no_search" },
      },
    ];
  }
  const primaryBrand = request.upgradePrimaryBrand;
  // 剩余 wall clock：0 → 一个预览都不发（等价于 0 个分享额度），后续请求不再发出。
  const deadlineAtMs = Date.now() + Math.max(0, budget.ms);
  const effectiveShares = Date.now() >= deadlineAtMs ? 0 : Math.max(0, budget.shares);
  const evaluations = evaluateUpgradeCandidates({
    episodeCodes,
    snapshots: mapped,
    previewBudget: effectiveShares,
    ...(primaryBrand ? { primaryBrand } : {}),
  });
  if (evaluations.length === 0) return [];

  // One link per share: prefer the variant that already carries the extraction code.
  const linkByShareKey = new Map<string, { url: string; password: string | null }>();
  for (const candidate of candidates) {
    const identity = normalizeShareIdentity(candidate.url);
    if (!identity) continue;
    const password = extractSharePassword(candidate.url, candidate.password);
    const existing = linkByShareKey.get(identity.key);
    if (!existing || (!existing.password && password)) {
      linkByShareKey.set(identity.key, { url: candidate.url, password });
    }
  }

  const previewCache = new Map<string, UpgradePreviewListing | null>();
  let sharesLeft = Math.max(0, budget.shares);
  let requestsLeft = Math.max(0, budget.requests);
  const verdicts: UpgradeVerdictResult[] = [];
  for (const evaluation of evaluations) {
    for (const shareKey of evaluation.previewOrder) {
      if (previewCache.has(shareKey)) continue;
      const link = linkByShareKey.get(shareKey);
      if (
        !request.upgradePreview ||
        sharesLeft <= 0 ||
        requestsLeft <= 0 ||
        Date.now() >= deadlineAtMs ||
        !link
      ) {
        previewCache.set(shareKey, null);
        continue;
      }
      sharesLeft -= 1;
      const remainingMs = Math.max(1, deadlineAtMs - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), remainingMs);
          (timer as { unref?: () => void }).unref?.();
        });
        const listing = await Promise.race([
          request.upgradePreview({
            url: link.url,
            ...(link.password ? { password: link.password } : {}),
            episodeNumber: evaluation.episodeNumber,
            maxRequests: requestsLeft,
            deadlineAtMs,
          }),
          timeout,
        ]);
        if (timer) clearTimeout(timer);
        if (listing === null) {
          // The wall clock ran out mid-preview: no further preview request may be issued.
          requestsLeft = 0;
          previewCache.set(shareKey, null);
        } else {
          requestsLeft -= Math.max(1, listing.requests ?? 1);
          previewCache.set(shareKey, listing);
        }
      } catch {
        if (timer) clearTimeout(timer);
        requestsLeft -= 1;
        previewCache.set(shareKey, null);
      }
    }
    verdicts.push(
      decideEpisodeUpgrade({
        episodeCode: evaluation.episodeCode,
        episodeNumber: evaluation.episodeNumber,
        primaryStorageId: request.upgradePrimaryStorageId ?? "",
        ...(primaryBrand ? { primaryBrand } : {}),
        existingCopies: request.upgradeExistingCopies?.[evaluation.episodeCode] ?? [],
        shortlist: evaluation.shortlist,
        previewFor: (shareKey) => previewCache.get(shareKey) ?? null,
        previewBudget: effectiveShares,
      }),
    );
  }

  return [
    {
      type: "upgrade_shortlist",
      message: `画质升级候选收敛：${evaluations.length} 集待评估（本轮快照）`,
      data: {
        // P3: 主盘品牌无法识别时的降级（回退到所有非 magnet 分享）在审计里显式标注。
        primaryBrand: primaryBrand ?? "primary_brand_unknown",
        episodes: evaluations.map((evaluation) => ({
          episodeCode: evaluation.episodeCode,
          totalCandidates: evaluation.shortlist.totalCandidates,
          uniqueShares: evaluation.shortlist.uniqueShares,
          explicit: evaluation.explicitEntries,
          previewOrder: evaluation.previewOrder,
        })),
      },
    },
    {
      type: "upgrade_decision",
      message: `画质升级评估：${verdicts.filter((v) => v.verdict === "allow_upgrade").length} 集允许升级 / ${verdicts.filter((v) => v.verdict === "refuse").length} 集拒绝 / ${verdicts.filter((v) => v.verdict === "skip").length} 集跳过（仅审计，未转存）`,
      data: {
        decisions: verdicts.map((verdict) => ({
          episodeCode: verdict.episodeCode,
          verdict: verdict.verdict,
          reason: verdict.reason,
          candidateRef: verdict.candidateRef,
          shareKey: verdict.shareKey,
          attempts: verdict.attempts,
        })),
      },
    },
  ];
}

export async function runAcquisitionV2Workflow(
  request: RunAcquisitionV2WorkflowRequest,
): Promise<RunAcquisitionV2WorkflowResult> {
  const multiDrive = Boolean(!request.stagingRecovery && request.drives && request.drives.length > 0);
  const directories = await resolveAcquisitionDirectories(request, multiDrive);

  // Harness-level leak guard: whatever the agent does (covers, fails, or
  // reportNoCoverage), the run's staging dir is discarded when this returns or
  // throws — the 斗破苍穹 335-file leak fix. The agent keeps its own discardStaging
  // (and normally calls it); this is the deterministic backstop.
  // The cleanup reads the show dir back afterwards: a delete the provider quietly
  // ignored (123 file/trash + string FileId, 2026-09-20) must surface as a
  // `staging_leaked` audit event instead of vanishing behind {removed:true}.
  const leaks: StagingLeak[] = [];
  const unverified: StagingCleanupUnverified[] = [];
  const kept: StagingKeptUnmoved[] = [];
  // Assigned inside runAcquisitionV2 the moment the sandbox exists, so a throw
  // from the agent loop still lets this finally see files whose move failed.
  const unmovedStaging: { read: (() => string[]) | null } = { read: null };
  const terminalCleanup: { read: (() => boolean) | null } = { read: null };
  const runBody = async (): Promise<RunAcquisitionV2WorkflowResult> => {
  const seasonsForSync = request.seasons.map((season) => ({
    seasonNumber: season.seasonNumber,
    latestAiredEpisode: season.latestAiredEpisode,
    ...(season.placeholderEpisodes && season.placeholderEpisodes.length > 0
      ? { placeholderEpisodes: season.placeholderEpisodes }
      : {}),
  }));
  const priorObtained = request.priorObtained ?? [];

  // 7b — sync the need from the DB marks (应有 − 实有). No 115 scan, no parser.
  const before = syncSeasonNeed({ seasons: seasonsForSync, obtained: priorObtained });
  // A user request runs the agent even on a complete library: the episodes to
  // replace are obtained (the old file is there), so they are never "missing".
  // A leftover may be the only copy of an episode the DB already calls obtained.
  if (before.missing.length === 0 && !request.userRequest && !request.stagingRecovery) {
    // Already current — no agent run, no side effects (the type-3 no-op path).
    // CN-03: an upgrade evaluation cannot run here either — with no run there is no
    // snapshot, and CN-03 forbids starting a search just to look for upgrades. Record
    // that explicitly instead of silently swallowing the pending evaluation.
    // CN-03: with no agent run there is no NEW snapshot, but snapshots already available
    // for this season (request.upgradeReusableSnapshots) are still evaluated — no search is
    // started. With none, record the explicit skip.
    const upgradeSkipEvents = await buildUpgradeAuditEvents(
      request,
      request.upgradeReusableSnapshots ?? [],
      {
        shares: SHARE_PREVIEW_BUDGET.maxShares,
        requests: SHARE_PREVIEW_BUDGET.maxRequests,
        ms: SHARE_PREVIEW_BUDGET.maxWallMs,
      },
    );
    return {
      directories,
      missingBefore: [],
      outcome: EMPTY_OUTCOME,
      agentText: "",
      stillMissing: [],
      obtained: before.obtained,
      providerAhead: before.providerAhead,
      auditEvents: upgradeSkipEvents,
    };
  }

  // Run the strong TV/anime agent over the sandbox.
  const v2 = await runAcquisitionV2({
    provider: request.provider,
    executor: request.executor,
    model: request.model,
    workflowRunId: request.workflowRunId,
    target: {
      kind: "tv",
      title: request.title.name,
      aliases: request.title.aliases,
      year: request.title.year,
      seasons: request.seasons.map((season) => season.seasonNumber),
      // Only the truly missing ones: episodes to replace join the need inside the
      // orchestrator and are described separately in the USER REQUESTS block.
      missingEpisodes: before.missing,
      qualityPreference: request.qualityPreference,
      ...(request.title.tmdbId ? { tmdbId: request.title.tmdbId } : {}),
    },
    stagingDirectoryId: directories.stagingDirectoryId,
    targetSeasonDirectoryIds: directories.seasonDirectoryIds,
    ...(request.searchBudget === undefined ? {} : { searchBudget: request.searchBudget }),
    ...(request.maxSteps === undefined ? {} : { maxSteps: request.maxSteps }),
    ...(request.preferredLanguage === undefined ? {} : { preferredLanguage: request.preferredLanguage }),
    ...(request.originCountries === undefined ? {} : { originCountries: request.originCountries }),
    ...(request.searchHints === undefined ? {} : { searchHints: request.searchHints }),
    ...(request.qualityGuidance === undefined ? {} : { qualityGuidance: request.qualityGuidance }),
    ...(request.selectionPreference === undefined ? {} : { selectionPreference: request.selectionPreference }),
    ...(request.searchProfile === undefined ? {} : { searchProfile: request.searchProfile }),
    ...(request.storageProvider === undefined ? {} : { storageProvider: request.storageProvider }),
    ...(request.assrtToken === undefined ? {} : { assrtToken: request.assrtToken }),
    ...(request.localSubtitlePort === undefined ? {} : { localSubtitlePort: request.localSubtitlePort }),
    ...(request.jevJudge === undefined ? {} : { jevJudge: request.jevJudge }),
    ...(request.deadLinkStore ? { deadLinkStore: request.deadLinkStore } : {}),
    ...(request.memory ? { memory: request.memory } : {}),
    ...(request.userRequest ? { userRequest: request.userRequest } : {}),
    ...(request.stagingRecovery
      ? { stagingRecovery: true as const, protectExisting: { episodes: "unknown" as const } }
      : request.protectExisting
        ? { protectExisting: request.protectExisting }
        : {}),
    ...(request.rejectedLookup ? { rejectedLookup: request.rejectedLookup } : {}),
    ...(request.linkHistory ? { linkHistory: request.linkHistory } : {}),
    ...(request.titleResearch === undefined ? {} : { titleResearch: request.titleResearch }),
    ...(request.drives === undefined ? {} : { drives: request.drives }),
    ...(request.onProgress ? { onProgress: request.onProgress } : {}),
    unmovedStaging,
    ...(request.stagingRecovery ? { terminalCleanup } : {}),
  });

  // Reconcile from the AGENT'S coverage (its markObtained), NOT a 115 re-scan:
  // 实有 after = prior DB marks ∪ what the agent marked this run (§1.13/§7b).
  // An episode the user asked to replace is in priorObtained, so it stays obtained
  // whether or not the replacement landed. The agent's side carries such an episode
  // only once it was reported replaced (sandbox finish): one declared file-less and
  // reported not_found never becomes obtained on a bare mark.
  const after = syncSeasonNeed({
    seasons: seasonsForSync,
    obtained: [...priorObtained, ...v2.coverage.obtained],
  });

  // CN-03: evaluate already-obtained episodes for a quality upgrade against THIS run's
  // recalled snapshots (never a new search). Audit only — no transfer here.
  // CN-03: evaluate already-obtained episodes for a quality upgrade against THIS run's
  // recalled snapshots (never a new search). Audit only — no transfer here.
  // Shared budget: only what this run's need-driven previews left over (never a reset).
  const upgradeBudget = v2.previewBudgetRemaining ?? {
    shares: SHARE_PREVIEW_BUDGET.maxShares,
    requests: SHARE_PREVIEW_BUDGET.maxRequests,
    ms: SHARE_PREVIEW_BUDGET.maxWallMs,
  };
  const upgradeEvents: AuditEvent[] = await buildUpgradeAuditEvents(
    request,
    v2.outcome.resourceSnapshots,
    upgradeBudget,
  );

  // Best-effort real landed size for the notification (true per-episode bytes,
  // not a claimed quality). Reads AFTER the acquisition succeeded; on the heavy
  // run where the 115 call budget is spent this returns undefined rather than
  // throwing, so the size is simply omitted — never failing a good run.
  // A replace run skips it (like the movie path): its season dirs hold the old
  // AND the new copies, and the replace notification drops the size anyway.
  if (multiDrive && v2.touchedTargetDrives && v2.touchedTargetDrives.length > 0) {
    const firstTouched = v2.touchedTargetDrives[0]!;
    if (firstTouched.showDirectoryId) {
      directories.showDirectoryId = firstTouched.showDirectoryId;
    }
    for (const touched of v2.touchedTargetDrives) {
      for (const [seasonNum, dirId] of Object.entries(touched.seasonDirectoryIds)) {
        const sn = Number(seasonNum);
        if (!directories.seasonDirectoryIds[sn] && dirId) {
          directories.seasonDirectoryIds[sn] = dirId;
        }
      }
    }
  }

  let landed: { fileCount: number; totalBytes: number } | undefined;
  if (!request.userRequest) {
    if (!multiDrive) {
      landed = await readLandedSize(request.executor, Object.values(directories.seasonDirectoryIds));
    } else if (v2.touchedTargetDrives && v2.touchedTargetDrives.length > 0) {
      const parts = await Promise.all(
        v2.touchedTargetDrives.map((touched) => readLandedSize(touched.executor, touched.directoryIds)),
      );
      let totalFiles = 0;
      let totalBytes = 0;
      for (const part of parts) {
        if (part) {
          totalFiles += part.fileCount;
          totalBytes += part.totalBytes;
        }
      }
      if (totalFiles > 0) {
        landed = { fileCount: totalFiles, totalBytes };
      }
    }
  }

  return {
    directories,
    missingBefore: before.missing,
    outcome: v2.outcome,
    agentText: v2.text,
    stillMissing: after.missing,
    obtained: after.obtained,
    providerAhead: after.providerAhead,
    auditEvents: [...v2.auditEvents, ...upgradeEvents],
    ...(v2.originalFileNames ? { originalFileNames: v2.originalFileNames } : {}),
    ...(v2.touchedTargetDrives ? { touchedTargetDrives: v2.touchedTargetDrives } : {}),
    ...(landed ? { landedFileCount: landed.fileCount, landedBytes: landed.totalBytes } : {}),
    ...(v2.replacement ? { replacement: v2.replacement } : {}),
  };
  };

  // In multi-drive mode, MultiDriveStorageV2 runs its own per-drive staging cleanup
  // inside runAcquisitionV2's finally block.
  const result = multiDrive
    ? await runBody()
    : await withStagingCleanup(
        {
          executor: request.executor,
          stagingDirectoryId: directories.stagingDirectoryId,
          parentDirectoryId: directories.showDirectoryId,
          onLeak: (leak) => leaks.push(leak),
          onCleanupUnverified: (event) => unverified.push(event),
          keep: () => {
            const fileCount = unmovedStaging.read?.().length ?? 0;
            return fileCount > 0 ? { fileCount } : null;
          },
          // The adopted leftover can be the only copy. A throw must not delete it,
          // and a normal exit deletes it only after discardStaging. finish does not.
          ...(request.stagingRecovery
            ? { preserveOnThrow: true, discardOnNormalReturn: () => terminalCleanup.read?.() ?? false }
            : {}),
          onKept: (event) => kept.push(event),
        },
        runBody,
      );
  const stagingEvents = [
    ...leaks.map((leak) => stagingLeakAuditEvent(leak)),
    ...unverified.map((event) => stagingCleanupUnverifiedAuditEvent(event)),
    ...kept.map((event) => stagingKeptAuditEvent(event)),
  ];
  if (stagingEvents.length === 0) {
    return result;
  }
  return {
    ...result,
    auditEvents: [...result.auditEvents, ...stagingEvents],
  };
}