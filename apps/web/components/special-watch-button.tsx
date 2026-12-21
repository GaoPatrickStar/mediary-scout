"use client";

import { useState, useTransition } from "react";
import { LoaderCircle, Star } from "lucide-react";
import { useRouter } from "../lib/use-router";
import { toggleSpecialWatchAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { isDemoModeClient } from "../lib/demo-mode";

export function SpecialWatchButton({
  titleId,
  initialActive,
  intervalMinutes = 5,
}: {
  titleId: string;
  initialActive: boolean;
  intervalMinutes?: number;
}) {
  const router = useRouter();
  const [active, setActive] = useState(initialActive);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const demo = isDemoModeClient();

  if (demo) return null;

  const toggle = () => {
    const previous = active;
    setActive(!previous);
    setError(null);
    startTransition(async () => {
      const r = await runAction(
        () => toggleSpecialWatchAction(titleId),
        (msg) => {
          setActive(previous);
          setError(msg);
        },
      );
      if (!r.ok) return;
      if (!r.value.success) {
        setActive(previous);
        setError(r.value.message ?? "操作失败");
        return;
      }
      setActive(Boolean(r.value.active));
      router.refresh();
    });
  };

  return (
    <>
      <button
        type="button"
        className="sweep-preset"
        disabled={isPending}
        onClick={toggle}
        title={active ? `已开启特别关注，每 ${intervalMinutes} 分钟优先巡检` : `开启后每 ${intervalMinutes} 分钟优先巡检`}
        style={
          active
            ? {
                borderColor: "rgba(250, 204, 21, 0.55)",
                background: "rgba(250, 204, 21, 0.14)",
                color: "#fde047",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }
            : {
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }
        }
      >
        {isPending ? (
          <LoaderCircle size={14} className="spin" aria-hidden />
        ) : (
          <Star size={14} aria-hidden fill={active ? "currentColor" : "none"} />
        )}
        {active ? `特别关注中 · ${intervalMinutes}分钟` : "特别关注"}
      </button>
      {error ? (
        <span className="panel-note" style={{ color: "#f87171" }}>
          {error}
        </span>
      ) : null}
    </>
  );
}
