import { initializeNormalShareNotifications, sendNormalShareRevokeNotification,
  type CommittedShareRevoke } from "./family-share-notify-core";

export function initializeFamilyShareNotifications(): void {
  initializeNormalShareNotifications();
}
/** Called ONLY after confirmed COMMIT; replay must not send a new notification. */
export function afterCommittedShareRevoke(event: CommittedShareRevoke, _headers: Headers): number {
  return sendNormalShareRevokeNotification(event);
}
