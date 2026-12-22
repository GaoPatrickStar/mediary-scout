"use client";

import { useEffect, useRef, useState } from "react";

const POLL_INTERVAL_MS = 15_000;

/** Small live count of active (queued + running) acquisitions, shown on the 活动
 *  nav entry. Mobile nav + desktop footer each mount one instance; `visibleWhen`
 *  ensures only the instance matching the current viewport polls, and polling
 *  pauses while the tab is hidden. */
export function ActivityNavBadge({
  storageId,
  visibleWhen,
}: {
  storageId?: string | undefined;
  visibleWhen?: "mobile" | "desktop" | undefined;
}) {
  const [visible, setVisible] = useState(visibleWhen === undefined);
  const [count, setCount] = useState(0);
  const epochRef = useRef(0);

  useEffect(() => {
    if (!visibleWhen) {
      setVisible(true);
      return;
    }
    const mq = window.matchMedia("(max-width: 860px)");
    const sync = () => {
      const next = visibleWhen === "mobile" ? mq.matches : !mq.matches;
      setVisible(next);
      if (!next) {
        epochRef.current += 1;
        setCount(0);
      }
    };
    sync();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, [visibleWhen]);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const epochAtStart = epochRef.current;

    const scheduleNext = () => {
      if (!alive || epochRef.current !== epochAtStart || document.visibilityState === "hidden") return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    };

    const poll = async () => {
      if (!alive || epochRef.current !== epochAtStart || document.visibilityState === "hidden") return;
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 10_000);
      try {
        const params = new URLSearchParams({ since: new Date().toISOString() });
        if (storageId) params.set("w", storageId);
        const res = await fetch(`/api/activity?${params.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = (await res.json()) as { active?: unknown[] };
        if (alive && epochRef.current === epochAtStart) {
          setCount(Array.isArray(data.active) ? data.active.length : 0);
        }
      } catch {
        // transient — keep the last count
      } finally {
        clearTimeout(abortTimer);
        scheduleNext();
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

    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [storageId, visible]);

  if (!visible || count === 0) {
    return null;
  }
  return <span className="nav-badge">{count}</span>;
}
