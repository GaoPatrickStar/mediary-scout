"use client";

import { useEffect, useRef, useState } from "react";
import { isDemoModeClient } from "../lib/demo-mode";
import { DEMO_ACQUIRED_EVENT, demoSessionNotifications, listDemoAcquisitions } from "../lib/demo-session";
import { getLastSeen, LAST_SEEN_KEY, NOTIFICATIONS_SEEN_EVENT } from "../lib/notifications-seen";

const POLL_INTERVAL_MS = 30_000;

/** Unread count on the 通知 nav: notifications newer than this browser's last-seen
 *  watermark. Clears immediately when the 通知 page advances the watermark (same tab
 *  via custom event, other tabs via storage event), and pauses polling while hidden. */
export function NotificationsNavBadge({ storageId }: { storageId?: string | undefined }) {
  const [count, setCount] = useState(0);
  const [demoUnread, setDemoUnread] = useState(0);
  const latestCreatedAtsRef = useRef<string[]>([]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const recomputeFromCache = () => {
      const lastSeen = getLastSeen();
      const unread = latestCreatedAtsRef.current.filter((createdAt) => createdAt > lastSeen).length;
      if (alive) setCount(unread);
    };

    const scheduleNext = () => {
      if (!alive || document.visibilityState === "hidden") return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    };

    const poll = async () => {
      if (!alive || document.visibilityState === "hidden") return;
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 10_000);
      try {
        const url = storageId
          ? `/api/notifications/meta?w=${encodeURIComponent(storageId)}`
          : "/api/notifications/meta";
        const res = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!res.ok) return;
        const data = (await res.json()) as { createdAts?: string[] };
        latestCreatedAtsRef.current = Array.isArray(data.createdAts) ? data.createdAts : [];
        recomputeFromCache();
      } catch {
        // transient
      } finally {
        clearTimeout(abortTimer);
        scheduleNext();
      }
    };

    const onSeen = () => recomputeFromCache();
    const onStorage = (event: StorageEvent) => {
      if (event.key === LAST_SEEN_KEY || event.key === null) {
        recomputeFromCache();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      } else {
        void poll();
      }
    };

    window.addEventListener(NOTIFICATIONS_SEEN_EVENT, onSeen);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener(NOTIFICATIONS_SEEN_EVENT, onSeen);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [storageId]);

  useEffect(() => {
    if (!isDemoModeClient()) {
      return;
    }
    const recompute = () => {
      const lastSeen = getLastSeen();
      const unread = demoSessionNotifications(listDemoAcquisitions()).filter(
        (n) => n.createdAt > lastSeen,
      ).length;
      setDemoUnread(unread);
    };
    recompute();
    const id = window.setInterval(recompute, 2000);
    window.addEventListener(DEMO_ACQUIRED_EVENT, recompute);
    window.addEventListener(NOTIFICATIONS_SEEN_EVENT, recompute);
    return () => {
      window.clearInterval(id);
      window.removeEventListener(DEMO_ACQUIRED_EVENT, recompute);
      window.removeEventListener(NOTIFICATIONS_SEEN_EVENT, recompute);
    };
  }, []);

  const total = count + demoUnread;
  if (total === 0) {
    return null;
  }
  return <span className="nav-badge nav-badge-alert">{total}</span>;
}
