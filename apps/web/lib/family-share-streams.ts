import { randomUUID } from "node:crypto";
import { VIRTUAL_EMBY_SETTING_KEYS } from "@media-track/workflow";
import { getFamilyStore } from "./family-share-store";
import { subscribeShareRevocations } from "./family-share-notify-core";
import type { FamilyGrant } from "./family-share-types";
import { FamilyEmbyError } from "./family-share-library";
import { fingerprintEmbyMasterToken } from "./family-share-token";

const REGISTRY_KEY = Symbol.for("scout.family.stream-gates.v1");
interface Registry {
  gates: Set<FamilyStreamGate>;
  timer: ReturnType<typeof setInterval> | null;
  polling: boolean;
}
type RegistryGlobal = typeof globalThis & { [REGISTRY_KEY]?: Registry };

function registry(): Registry {
  const global = globalThis as RegistryGlobal;
  if (global[REGISTRY_KEY]) return global[REGISTRY_KEY];
  const state: Registry = { gates: new Set(), timer: null, polling: false };
  global[REGISTRY_KEY] = state;
  subscribeShareRevocations((event) => {
    if (!/^[1-9][0-9]{0,18}$/.test(event.grantVersion)) return;
    for (const gate of [...state.gates]) if (gate.grant.grantId === event.grantId && BigInt(gate.grant.grantVersion) < BigInt(event.grantVersion)) gate.close(new FamilyEmbyError(404, "RESOURCE_NOT_FOUND"));
  });
  return state;
}

/** Every Node execution context polls independently; notification is only acceleration. */
async function poll(state: Registry): Promise<void> {
  if (state.polling || !state.gates.size) return;
  state.polling = true;
  const snapshots = [...state.gates];
  const groups = new Map<string, FamilyStreamGate[]>();
  for (const gate of snapshots) {
    const key = JSON.stringify([gate.viewerId, gate.grant.grantId, gate.grant.grantVersion, gate.masterTokenFingerprint]);
    const group = groups.get(key) ?? []; group.push(gate); groups.set(key, group);
  }
  const entries = [...groups.values()];
  // Query size limits do not limit the number of authorized concurrent streams.
  const pending = new Set(snapshots);
  let expired = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timeout = setTimeout(() => {
      expired = true;
      for (const gate of pending) gate.close(new FamilyEmbyError(503, "AUTHORIZATION_UNAVAILABLE"));
      resolve();
    }, 1_000);
  });
  const work: Promise<void>[] = [];
  for (let start = 0; start < entries.length; start += 128) {
    const batch = entries.slice(start, start + 128);
    const task = (async () => {
      try {
        const rows = await getFamilyStore().read(async (tx) => {
          const params: unknown[] = [];
          const values = batch.map(([gate], index) => {
            params.push(gate!.viewerId, gate!.grant.grantId);
            return `($${index * 2 + 1},$${index * 2 + 2})`;
          });
          params.push(VIRTUAL_EMBY_SETTING_KEYS.token);
          return tx.query(`WITH requested(viewer_id,grant_id) AS (VALUES ${values.join(",")}) SELECT r.viewer_id,r.grant_id,g.owner_account_id,g.storage_id,CAST(g.grant_version AS text) AS grant_version,g.grant_state,a.is_disabled,a.is_owner AS member_role,o.is_owner AS owner_role,o.is_disabled AS owner_disabled,cs.account_id AS storage_owner,m.owner_account_id AS membership_owner,ats.value AS master_token FROM requested r LEFT JOIN family_share_grants g ON CAST(g.id AS text)=r.grant_id AND g.member_account_id=r.viewer_id LEFT JOIN accounts a ON a.id=r.viewer_id LEFT JOIN accounts o ON o.id=g.owner_account_id LEFT JOIN connected_storages cs ON cs.id=g.storage_id LEFT JOIN family_memberships m ON m.member_account_id=r.viewer_id LEFT JOIN account_settings ats ON ats.account_id=r.viewer_id AND ats.key=$${params.length}`, params);
        });
        if (expired) return;
        for (const group of batch) {
          const first = group[0]!;
          const row = rows.find((r) => r.viewer_id === first.viewerId && r.grant_id === first.grant.grantId);
          const disabled = (v: unknown) => v === true || v === 1 || v === 1n;
          const enabledKnown = (v: unknown) => v === false || v === 0 || v === 0n;
          const valid = row && fingerprintEmbyMasterToken(row.master_token) === first.masterTokenFingerprint && disabled(row.owner_role) && enabledKnown(row.member_role) && enabledKnown(row.is_disabled) && !disabled(row.owner_disabled) && enabledKnown(row.owner_disabled) && row.grant_state === "active" && row.grant_version === first.grant.grantVersion && row.owner_account_id === first.grant.ownerId && row.storage_id === first.grant.storageId && row.storage_owner === first.grant.ownerId && row.membership_owner === first.grant.ownerId;
          for (const gate of group) {
            pending.delete(gate);
            if (!valid) gate.close(new FamilyEmbyError(404, "RESOURCE_NOT_FOUND"));
          }
        }
      } catch {
        for (const group of batch) for (const gate of group) { pending.delete(gate); gate.close(new FamilyEmbyError(503, "AUTHORIZATION_UNAVAILABLE")); }
      }
    })();
    work.push(task);
  }
  try { await Promise.race([Promise.all(work).then(() => undefined), deadline]); }
  finally { if (timeout !== undefined) clearTimeout(timeout); state.polling = false; }
}

/** Bound permanently to ONE selected storage grant, never the viewer's whole grant set. */
export class FamilyStreamGate {
  readonly streamId = randomUUID();
  private readonly abort = new AbortController();
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private closed = false;
  private finished = false;
  private readonly onParentAbort = () => this.close(this.parent?.reason ?? new Error("Client disconnected"));
  readonly signal = this.abort.signal;
  constructor(readonly viewerId: string, readonly grant: FamilyGrant, readonly masterTokenFingerprint: string,
    private readonly parent?: AbortSignal) {
    if (!/^[0-9a-f]{64}$/.test(masterTokenFingerprint)) throw new FamilyEmbyError(401, "UNAUTHENTICATED");
    const state = registry();
    state.gates.add(this);
    console.info(JSON.stringify({ event: "family_stream_registered", streamId: this.streamId,
      viewerId, grantId: grant.grantId, grantVersion: grant.grantVersion, at: new Date().toISOString() }));
    if (!state.timer) {
      state.timer = setInterval(() => { void poll(state); }, 1_000);
      state.timer.unref?.();
    }
    if (parent?.aborted) this.onParentAbort();
    else parent?.addEventListener("abort", this.onParentAbort, { once: true });
  }
  assertOpen(): void { if (this.closed || this.signal.aborted) throw this.signal.reason ?? new FamilyEmbyError(404, "RESOURCE_NOT_FOUND"); }
  private detach(): void {
    this.parent?.removeEventListener("abort", this.onParentAbort);
    const state = registry(); state.gates.delete(this);
    if (!state.gates.size && state.timer) { clearInterval(state.timer); state.timer = null; }
  }
  close(reason: unknown): void {
    if (this.closed || this.finished) return;
    this.closed = true;
    // Error the downstream synchronously, even when read() stalls or the player stops pulling.
    try { this.controller?.error(reason); } catch { /* Downstream may already have cancelled. */ }
    // This is an output-gate timestamp, NOT proof of socket FIN/RST or last byte.
    const code = reason instanceof FamilyEmbyError ? reason.code : "STREAM_CANCELLED";
    console.info(JSON.stringify({ event: "family_stream_gate_closed", streamId: this.streamId,
      viewerId: this.viewerId, grantId: this.grant.grantId, grantVersion: this.grant.grantVersion,
      code, at: new Date().toISOString() }));
    this.detach();
    this.abort.abort(reason);
    const reader = this.reader;
    if (reader) void reader.cancel(reason).catch(() => undefined);
  }
  finish(): void { if (this.finished) return; this.finished = true; this.detach(); }
  wrap(response: Response): Response {
    this.assertOpen();
    if (!response.body) { this.finish(); return response; }
    const reader = response.body.getReader(); this.reader = reader;
    const gate = this;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { gate.controller = controller; if (gate.closed) controller.error(gate.signal.reason); },
      async pull(controller) {
        try {
          gate.assertOpen();
          const { done, value } = await reader.read();
          // No supplemental bytes may be enqueued after any asynchronous read closes the gate.
          gate.assertOpen();
          if (done) { gate.finish(); controller.close(); return; }
          controller.enqueue(value);
        } catch (error) { gate.close(error); }
      },
      cancel(reason) { gate.close(reason); },
    }, { highWaterMark: 0 });
    const headers = new Headers(response.headers); headers.set("Cache-Control", "private, no-store"); headers.delete("ETag");
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  }
}

export function cancelFamilyViewerStreams(viewerId: string, revokedFingerprint: string): void {
  // Never cancel a newer authenticated generation after disable/enable races.
  for (const gate of [...registry().gates]) if (gate.viewerId === viewerId && gate.masterTokenFingerprint === revokedFingerprint) {
    gate.close(new FamilyEmbyError(401, "ACCOUNT_DISABLED"));
  }
}
