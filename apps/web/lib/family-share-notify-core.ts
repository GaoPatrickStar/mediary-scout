/** Local acceleration only; database authorization remains authoritative. */
export interface CommittedShareRevoke {
  readonly committed: true;
  readonly requestId: string;
  readonly operationId: string;
  readonly grantId: string;
  readonly grantVersion: string;
  readonly replayed: boolean;
}
export type ShareRevokeListener = (event: CommittedShareRevoke) => void;
const BUS_KEY = Symbol.for("scout.family.share-revoke.listeners.v1");
type BusGlobal = typeof globalThis & { [BUS_KEY]?: Set<ShareRevokeListener> };
export function initializeNormalShareNotifications(): Set<ShareRevokeListener> {
  const state = globalThis as BusGlobal;
  return state[BUS_KEY] ??= new Set<ShareRevokeListener>();
}
export function subscribeShareRevocations(listener: ShareRevokeListener): () => void {
  const listeners = initializeNormalShareNotifications();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function sendNormalShareRevokeNotification(event: CommittedShareRevoke): number {
  if (event.committed !== true) throw new Error("Share notification requires confirmed commit");
  if (event.replayed) return 0;
  let delivered = 0;
  let failed = 0;
  for (const listener of [...initializeNormalShareNotifications()]) {
    try { listener(event); delivered += 1; } catch { failed += 1; }
  }
  console.info(JSON.stringify({ event: "share_revoke_notify_sent", requestId: event.requestId,
    operationId: event.operationId, grantId: event.grantId, grantVersion: event.grantVersion,
    delivered, failed, at: new Date().toISOString() }));
  return delivered;
}
