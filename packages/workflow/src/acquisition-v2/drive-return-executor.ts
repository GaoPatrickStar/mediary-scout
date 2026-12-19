/**
 * CN-02 v1.2 — primary-drive return executor (port-driven, no direct IO).
 *
 * Runs one season's ReturnPlan through its phases:
 *   transfer → stage → land → persist → verify_playable → recycle → reconcile → done
 * with a checkpoint written after EVERY phase (crash re-entry resumes where it stopped),
 * per-episode failure isolation (a failed episode stays on the secondary drive and never
 * affects the run's new episodes), and a recycle gate that requires the grayscale switch
 * to be ON plus a persisted AND playable-verified primary copy.
 */

import {
  advanceReturnItem,
  canRecycleReturnItem,
  keepReturnItemSecondary,
  primaryQualityAllowsReturn,
  type ReturnItem,
  type SeasonReturnPlan,
} from "./drive-return.js";

export interface DriveReturnPorts {
  /** Locate a primary-drive video already staged this run for the episode (whole pack reuse). */
  findStagedFile(input: { item: ReturnItem }): Promise<{ fileId: string; quality?: string | null } | null>;
  /** ONE extra primary-native transfer for this season (budget enforced by the planner). */
  transferOnPrimary(input: { item: ReturnItem }): Promise<{
    ok: boolean;
    fileIds: string[];
    quality?: string | null;
    reason?: string;
  }>;
  /** Move the exact staged file into the primary season directory. */
  landToSeason(input: { item: ReturnItem; fileId: string }): Promise<{
    moved: boolean;
    toFileId?: string;
    reason?: string;
  }>;
  /** Re-read + persist the primary copy (episode_copies / episode_states). */
  persistPrimaryCopy(input: { item: ReturnItem; toFileId: string }): Promise<{
    persisted: boolean;
    reason?: string;
  }>;
  /** Verify the primary file is really playable (real file id + playable mapping + readable stream). */
  verifyPlayable(input: { item: ReturnItem; toFileId: string }): Promise<{
    playable: boolean;
    reason?: string;
  }>;
  /** Recycle (trash) ONE exact secondary file id — never a directory, never permanent. */
  recycleSecondary(input: { item: ReturnItem; fromFileId: string }): Promise<{
    recycled: boolean;
    reason?: string;
  }>;
  /** CN-02: quality of the primary copy actually landed (real file name / persisted copy). */
  primaryCopyQuality?(input: { item: ReturnItem; toFileId: string }): Promise<string | null>;
  /** CN-02: quality of the secondary copy being replaced (episode_copies row). */
  secondaryCopyQuality?(input: { item: ReturnItem }): Promise<string | null>;
  /** Recompute the cross-drive union + playback cache after a recycle. */
  reconcile(input: { item: ReturnItem }): Promise<{ reconciled: boolean; reason?: string }>;
  saveCheckpoint(item: ReturnItem): Promise<void>;
  now(): string;
  /** Grayscale switch — OFF by default; while false nothing is recycled. */
  recycleEnabled: boolean;
  onPhase?(item: ReturnItem): void;
}

export interface SeasonDriveReturnResult {
  items: ReturnItem[];
  extraTransfersUsed: number;
}

export async function executeSeasonDriveReturn(
  plan: SeasonReturnPlan,
  ports: DriveReturnPorts,
): Promise<SeasonDriveReturnResult> {
  const items: ReturnItem[] = [];
  const extraTransfersUsed = plan.extraTransfersUsed;
  /** One primary-native transfer per chosen candidate: every episode that candidate
   *  covers reuses the SAME transfer (P2-B budget is per transfer, not per episode). */
  const sharedTransfers = new Map<
    string,
    { ok: boolean; fileIds: string[]; quality?: string | null; reason?: string }
  >();

  for (const planned of plan.items) {
    let item = planned;
    const save = async (): Promise<void> => {
      await ports.saveCheckpoint(item);
      ports.onPhase?.(item);
    };
    const close = async (reason: string): Promise<ReturnItem> => {
      const closed =
        item.phase === "done" || item.phase === "kept_secondary"
          ? item
          : advanceReturnItem(item, { type: "aborted", reason }, ports.now());
      item = closed;
      await save();
      return item;
    };

    try {
      if (item.phase === "kept_secondary" || item.phase === "done") {
        // Record why a planned item was not attempted (audit trail); a kept_secondary
        // record is ignored by the next patrol's checkpoint restore (re-planned then).
        if (item.phase === "kept_secondary") await save();
        items.push(item);
        continue;
      }

      if (item.phase === "transfer") {
        const transferKey = item.primaryCandidateId ?? `episode:${item.episodeCode}`;
        let transfer = sharedTransfers.get(transferKey);
        if (!transfer) {
          transfer = await ports.transferOnPrimary({ item });
          sharedTransfers.set(transferKey, transfer);
        }
        if (!transfer.ok || transfer.fileIds.length === 0) {
          items.push(await close(transfer.reason ?? "primary_transfer_failed"));
          continue;
        }
        item = advanceReturnItem(
          item,
          { type: "source_verified", fileIds: transfer.fileIds, quality: transfer.quality ?? null },
          ports.now(),
        );
        await save();
      }

      if (item.phase === "stage") {
        let stagedFileId = item.toFileIds[0];
        // A shared pack transfer lands one file per episode — resolve THIS episode's
        // own staged file instead of reusing the pack's first file id.
        if (item.primaryCandidateId || !stagedFileId) {
          const staged = await ports.findStagedFile({ item });
          if (staged) stagedFileId = staged.fileId;
        }
        if (!stagedFileId) {
          items.push(await close("staged_file_missing"));
          continue;
        }
        item = advanceReturnItem(item, { type: "staged", fileIds: [stagedFileId] }, ports.now());
        await save();
      }

      if (item.phase === "land") {
        const fileId = item.toFileIds[0];
        if (!fileId) {
          items.push(await close("no_staged_file_id"));
          continue;
        }
        const landed = await ports.landToSeason({ item, fileId });
        if (!landed.moved || !landed.toFileId) {
          items.push(await close(landed.reason ?? "land_failed"));
          continue;
        }
        item = advanceReturnItem(item, { type: "landed", toFileIds: [landed.toFileId] }, ports.now());
        await save();
      }

      if (item.phase === "persist") {
        const toFileId = item.toFileIds[0];
        if (!toFileId) {
          items.push(await close("no_landed_file_id"));
          continue;
        }
        const persisted = await ports.persistPrimaryCopy({ item, toFileId });
        if (!persisted.persisted) {
          items.push(await close(persisted.reason ?? "persist_failed"));
          continue;
        }
        item = advanceReturnItem(item, { type: "persisted", toFileIds: [toFileId] }, ports.now());
        await save();
      }

      if (item.phase === "verify_playable" && item.reason === "quality_verify_after_transfer") {
        // The candidate's title was only a hint — the REAL landed file must prove it is
        // >= the secondary copy. No quality ports = cannot verify = keep the secondary.
        const toFileId = item.toFileIds[0];
        if (!toFileId || !ports.primaryCopyQuality || !ports.secondaryCopyQuality) {
          item = keepReturnItemSecondary(item, "quality_unknown", ports.now());
          await save();
          items.push(item);
          continue;
        }
        const primaryQuality = await ports.primaryCopyQuality({ item, toFileId });
        const secondaryQuality = await ports.secondaryCopyQuality({ item });
        const gate = primaryQualityAllowsReturn(primaryQuality, secondaryQuality);
        if (!gate.allowed) {
          item = keepReturnItemSecondary(item, gate.reason, ports.now());
          await save();
          items.push(item);
          continue;
        }
      }

      if (item.phase === "verify_playable") {
        const toFileId = item.toFileIds[0];
        if (!toFileId) {
          items.push(await close("no_landed_file_id"));
          continue;
        }
        const verify = await ports.verifyPlayable({ item, toFileId });
        if (!verify.playable) {
          item = advanceReturnItem(
            item,
            { type: "playable_failed", reason: verify.reason ?? "not_playable" },
            ports.now(),
          );
          await save();
          items.push(item);
          continue;
        }
        item = advanceReturnItem(item, { type: "playable_verified" }, ports.now());
        await save();
      }

      if (item.phase === "recycle") {
        const gate = canRecycleReturnItem(item, {
          recycleEnabled: ports.recycleEnabled,
          primaryPersisted: true,
          playableVerified: true,
        });
        if (!gate.allowed) {
          item = keepReturnItemSecondary(item, gate.reason, ports.now());
          await save();
          items.push(item);
          continue;
        }
        let recycledAll = true;
        let failureReason = "recycle_failed";
        for (const fromFileId of item.fromFileIds) {
          const recycled = await ports.recycleSecondary({ item, fromFileId });
          if (!recycled.recycled) {
            recycledAll = false;
            failureReason = recycled.reason ?? "recycle_failed";
            break;
          }
        }
        if (!recycledAll) {
          item = advanceReturnItem(item, { type: "recycle_failed", reason: failureReason }, ports.now());
          await save();
          items.push(item);
          continue;
        }
        item = advanceReturnItem(item, { type: "recycled" }, ports.now());
        await save();
      }

      if (item.phase === "reconcile") {
        const reconciled = await ports.reconcile({ item });
        if (!reconciled.reconciled) {
          items.push(await close(reconciled.reason ?? "reconcile_failed"));
          continue;
        }
        item = advanceReturnItem(item, { type: "reconciled" }, ports.now());
        await save();
      }

      items.push(item);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const closed =
        item.phase === "done" || item.phase === "kept_secondary"
          ? item
          : advanceReturnItem(item, { type: "aborted", reason: `error:${reason}` }, ports.now());
      try {
        await ports.saveCheckpoint(closed);
      } catch {
        // A checkpoint failure never escapes the executor — the episode stays on the
        // secondary drive (nothing was recycled) and the next run re-reads the truth.
      }
      items.push(closed);
    }
  }

  return { items, extraTransfersUsed };
}
