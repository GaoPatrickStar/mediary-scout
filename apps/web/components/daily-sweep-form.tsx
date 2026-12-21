"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { LoaderCircle, Plus, Star, X } from "lucide-react";
import {
  saveDailySweepTimesAction,
  savePatrolIntervalAction,
  saveSpecialWatchIntervalAction,
  toggleSpecialWatchAction,
} from "../app/actions";
import { runAction } from "../lib/run-action";

export interface SpecialWatchItem {
  titleId: string;
  tmdbId: number;
  title: string;
}

/**
 * 定时巡检配置：
 * - 支持「按间隔循环巡检」（如每 1 小时）或「按每日固定时间点」（1~6 个北京时间点）
 * - 支持「特别关注」高频独立巡检（默认每 5 分钟），并管理关注列表
 */
export function DailySweepForm({
  initial,
  max,
  initialIntervalMinutes = 0,
  initialSpecialWatchIntervalMinutes = 5,
  specialWatchTitles = [],
}: {
  initial: string[];
  max: number;
  initialIntervalMinutes?: number;
  initialSpecialWatchIntervalMinutes?: number;
  specialWatchTitles?: SpecialWatchItem[];
}) {
  const router = useRouter();
  const [times, setTimes] = useState(initial);
  const [draft, setDraft] = useState("12:00");
  const [intervalMinutes, setIntervalMinutes] = useState(initialIntervalMinutes);
  const [customInterval, setCustomInterval] = useState(
    String(initialIntervalMinutes > 0 ? initialIntervalMinutes : 60),
  );
  const [specialInterval, setSpecialInterval] = useState(initialSpecialWatchIntervalMinutes);
  const [watchList, setWatchList] = useState(specialWatchTitles);
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<string | null>(null);
  const [specialNote, setSpecialNote] = useState<string | null>(null);

  const flash = (setter: (v: string | null) => void, msg: string) => {
    setter(msg);
    setTimeout(() => setter(null), 3000);
  };

  const persistTimes = (next: string[], previous: string[]) => {
    startTransition(async () => {
      const r = await runAction(
        () => saveDailySweepTimesAction(next),
        (msg) => {
          setTimes(previous);
          flash(setNote, `❌ ${msg}`);
        },
      );
      if (!r.ok) return;
      const res = r.value;
      if (!res.success) {
        setTimes(previous);
        flash(setNote, `❌ ${res.message}`);
      } else {
        flash(setNote, "✅ 已保存");
        router.refresh();
      }
    });
  };

  const persistInterval = (nextMinutes: number) => {
    const previous = intervalMinutes;
    setIntervalMinutes(nextMinutes);
    if (nextMinutes > 0) setCustomInterval(String(nextMinutes));
    startTransition(async () => {
      const r = await runAction(
        () => savePatrolIntervalAction(nextMinutes),
        (msg) => {
          setIntervalMinutes(previous);
          flash(setNote, `❌ ${msg}`);
        },
      );
      if (!r.ok) return;
      if (!r.value.success) {
        setIntervalMinutes(previous);
        flash(setNote, `❌ ${r.value.message}`);
      } else {
        flash(
          setNote,
          nextMinutes > 0 ? `✅ 已切换为每 ${nextMinutes} 分钟自动巡检` : "✅ 已切换为按每日固定时间点巡检",
        );
        router.refresh();
      }
    });
  };

  const persistSpecialInterval = (nextMinutes: number) => {
    const previous = specialInterval;
    setSpecialInterval(nextMinutes);
    startTransition(async () => {
      const r = await runAction(
        () => saveSpecialWatchIntervalAction(nextMinutes),
        (msg) => {
          setSpecialInterval(previous);
          flash(setSpecialNote, `❌ ${msg}`);
        },
      );
      if (!r.ok) return;
      if (!r.value.success) {
        setSpecialInterval(previous);
        flash(setSpecialNote, `❌ ${r.value.message}`);
      } else {
        flash(setSpecialNote, `✅ 特别关注间隔已设为每 ${nextMinutes} 分钟`);
        router.refresh();
      }
    });
  };

  const removeSpecialWatch = (titleId: string) => {
    const previous = watchList;
    setWatchList(watchList.filter((w) => w.titleId !== titleId));
    startTransition(async () => {
      const r = await runAction(
        () => toggleSpecialWatchAction(titleId),
        (msg) => {
          setWatchList(previous);
          flash(setSpecialNote, `❌ ${msg}`);
        },
      );
      if (!r.ok) return;
      if (!r.value.success) {
        setWatchList(previous);
        flash(setSpecialNote, `❌ ${r.value.message}`);
      } else {
        flash(setSpecialNote, "✅ 已移出特别关注");
        router.refresh();
      }
    });
  };

  const applyTimes = (next: string[]) => {
    if (next.length === times.length && next.every((t, i) => t === times[i])) return;
    const previous = times;
    setTimes(next);
    persistTimes(next, previous);
  };

  const add = (value: string) => {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return;
    const next = [...new Set([...times, value])].sort();
    if (next.length === times.length || next.length > max) return;
    applyTimes(next);
  };

  const remove = (value: string) => {
    if (times.length <= 1) return;
    applyTimes(times.filter((t) => t !== value));
  };

  const isIntervalMode = intervalMinutes > 0;

  return (
    <div className="push-form">
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
        <button
          type="button"
          className={isIntervalMode ? "primary-button" : "sweep-preset"}
          disabled={isPending}
          onClick={() => {
            if (!isIntervalMode) persistInterval(Number(customInterval) || 60);
          }}
        >
          按间隔循环巡检
        </button>
        <button
          type="button"
          className={!isIntervalMode ? "primary-button" : "sweep-preset"}
          disabled={isPending}
          onClick={() => {
            if (isIntervalMode) persistInterval(0);
          }}
        >
          按每日固定时间点
        </button>
      </div>

      {isIntervalMode ? (
        <div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {[
              { label: "30 分钟", value: 30 },
              { label: "1 小时", value: 60 },
              { label: "2 小时", value: 120 },
              { label: "6 小时", value: 360 },
            ].map((preset) => (
              <button
                key={preset.value}
                type="button"
                className={intervalMinutes === preset.value ? "primary-button" : "sweep-preset"}
                disabled={isPending}
                onClick={() => persistInterval(preset.value)}
              >
                每 {preset.label}
              </button>
            ))}
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <input
                type="number"
                min={5}
                max={1440}
                step={5}
                className="setting-control"
                style={{ width: 84 }}
                value={customInterval}
                onChange={(e) => setCustomInterval(e.target.value)}
                aria-label="自定义巡检间隔（分钟）"
              />
              <span className="panel-note">分钟</span>
              <button
                type="button"
                className="sweep-preset"
                disabled={isPending}
                onClick={() => {
                  const n = Math.floor(Number(customInterval));
                  if (Number.isInteger(n) && n >= 5 && n <= 1440) persistInterval(n);
                }}
              >
                应用
              </button>
            </span>
          </div>
          <p className="panel-note" style={{ marginTop: 10 }}>
            当前每 {intervalMinutes >= 60 && intervalMinutes % 60 === 0 ? `${intervalMinutes / 60} 小时` : `${intervalMinutes} 分钟`}自动巡检一次在更剧集（正在连载的新番优先排在前面）。
          </p>
        </div>
      ) : (
        <div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {times.map((time) => (
              <span key={time} className="sweep-chip">
                {time}
                {times.length > 1 ? (
                  <button
                    type="button"
                    className="sweep-chip-remove"
                    aria-label={`删除 ${time}`}
                    disabled={isPending}
                    onClick={() => remove(time)}
                  >
                    <X size={12} aria-hidden />
                  </button>
                ) : null}
              </span>
            ))}
            {times.length < max ? (
              <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                <input
                  type="time"
                  className="setting-control"
                  style={{ width: 120 }}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  aria-label="新增巡检时间"
                />
                <button type="button" className="primary-button" disabled={isPending} onClick={() => add(draft)}>
                  {isPending ? <LoaderCircle size={14} className="spin" aria-hidden /> : <Plus size={14} aria-hidden />}
                  添加时间
                </button>
              </span>
            ) : null}
            <button type="button" className="sweep-preset" disabled={isPending} onClick={() => applyTimes(["06:00", "21:00"])}>
              预设：早晚各一次
            </button>
          </div>
          <p className="panel-note" style={{ marginTop: 10 }}>
            最多 {max} 个时间点（北京时间）。到点时应用未运行？下次启动会自动补跑一次。
          </p>
        </div>
      )}

      {note ? (
        <p className="panel-note" style={{ marginTop: 6 }}>
          {note}
        </p>
      ) : null}

      <div style={{ marginTop: 18, paddingTop: 14, borderTop: "1px solid #2a2a2a" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <Star size={14} aria-hidden style={{ color: "#fde047" }} />
          <strong style={{ fontSize: 13 }}>特别关注（高频独立巡检）</strong>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {[3, 5, 10, 15].map((m) => (
            <button
              key={m}
              type="button"
              className={specialInterval === m ? "primary-button" : "sweep-preset"}
              disabled={isPending}
              onClick={() => persistSpecialInterval(m)}
            >
              每 {m} 分钟
            </button>
          ))}
        </div>
        {watchList.length > 0 ? (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            {watchList.map((item) => (
              <span key={item.titleId} className="sweep-chip">
                <Link href={`/show/${item.tmdbId}`} style={{ color: "inherit", textDecoration: "none" }}>
                  {item.title}
                </Link>
                <button
                  type="button"
                  className="sweep-chip-remove"
                  aria-label={`移除特别关注 ${item.title}`}
                  disabled={isPending}
                  onClick={() => removeSpecialWatch(item.titleId)}
                >
                  <X size={12} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        ) : (
          <p className="panel-note" style={{ marginTop: 8 }}>
            暂无特别关注作品。在任意已追踪剧集的详情页点击「特别关注」即可每 {specialInterval} 分钟优先巡检（无新集时不产生空记录；搜源无果或失败时该季自动冷却 30 分钟，防止触发风控与浪费额度）。
          </p>
        )}
        {specialNote ? (
          <p className="panel-note" style={{ marginTop: 6 }}>
            {specialNote}
          </p>
        ) : null}
      </div>
    </div>
  );
}
