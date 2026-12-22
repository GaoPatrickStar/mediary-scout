/**
 * Adaptive Patrol Rhythm ("基于实际落盘历史的自适应巡检节律").
 *
 * Why: TMDB `air_date` is only a date string (no hour/timezone) reflecting the
 * broadcast platform, while cloud-drive shares often lag by hours or a full day
 * (e.g. a Saturday variety show landing Sunday evening BJT). Instead of hardcoding
 * weekdays or turning off 24/7 interval patrol:
 *  - Phase 1 (`learning`): for the first 7–14 days, observe every real new-episode
 *    landing captured by patrol and record its Beijing Time (UTC+8) weekday & time.
 *  - Phase 2 (`adaptive`): once learned, patrol every hour inside each observed
 *    landing window (`-2h` to `+8h`, wrapping across midnight), while outside those
 *    windows seasons with NO pending missing episodes step down to a 12-hour safety
 *    fallback check (so mid-season schedule shifts still get caught and re-learned).
 *  - Pending missing episodes and Special Watch titles are NEVER skipped.
 */

export const PATROL_RHYTHM_PROFILES_SETTING_KEY = "patrol_rhythm_profiles";

/** Minimum days to stay in full-frequency learning so multi-drop weekly shows
 *  (e.g. Fri + Sat variety shows) capture all of their weekly release days. */
export const PATROL_MIN_LEARNING_DAYS = 7;
/** After 14 days, even a single-drop weekly show with >=1 observation can adapt. */
export const PATROL_FULL_LEARNING_DAYS = 14;
/** Number of distinct-date landing observations that unlocks adaptive mode after 7 days. */
export const PATROL_MIN_DISTINCT_DAY_OBSERVATIONS = 2;
/** Lead/tail buffer around each observed Beijing-time landing (minutes). */
export const PATROL_WINDOW_LEAD_MINUTES = 120; // 2 hours before observed landing
export const PATROL_WINDOW_TAIL_MINUTES = 480; // 8 hours after observed landing
/** Safety fallback interval outside learned windows when no episode is missing (minutes). */
export const PATROL_OFF_WINDOW_FALLBACK_MINUTES = 720; // 12 hours
/** Rolling observation history cap per season (automatically tracks schedule shifts). */
export const PATROL_MAX_OBSERVATIONS_PER_SEASON = 16;

const BJT_OFFSET_MS = 8 * 60 * 60 * 1000;
const MINUTES_PER_DAY = 24 * 60;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface PatrolLandingObservation {
  episodeCode: string;
  /** ISO-8601 UTC timestamp when the episode actually landed in patrol. */
  landedAt: string;
  /** Beijing Time weekday: 0 = Sun, 1 = Mon, ..., 6 = Sat. */
  bjtWeekday: number;
  /** Beijing Time minute of day: 0..1439. */
  bjtMinuteOfDay: number;
  /** Beijing Time calendar date YYYY-MM-DD (used to count distinct release days). */
  bjtDate: string;
}

export interface SeasonPatrolRhythmProfile {
  trackedSeasonId: string;
  firstObservedAt: string;
  lastCheckedAt: string | null;
  observations: PatrolLandingObservation[];
  learnedWeekdays: number[];
  phase: "learning" | "adaptive";
}

export type PatrolRhythmProfileMap = Record<string, SeasonPatrolRhythmProfile>;

export interface BeijingDayParts {
  weekday: number;
  minuteOfDay: number;
  dateStr: string;
}

/** Convert any Date / timestamp into Beijing Time (UTC+8) weekday, minuteOfDay, and YYYY-MM-DD.
 *  Pure arithmetic on UTC getters — completely independent of host/container TZ env. */
export function toBeijingDayParts(date: Date): BeijingDayParts {
  const bjt = new Date(date.getTime() + BJT_OFFSET_MS);
  const year = bjt.getUTCFullYear();
  const month = String(bjt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(bjt.getUTCDate()).padStart(2, "0");
  return {
    weekday: bjt.getUTCDay(),
    minuteOfDay: bjt.getUTCHours() * 60 + bjt.getUTCMinutes(),
    dateStr: `${year}-${month}-${day}`,
  };
}

function weekMinute(weekday: number, minuteOfDay: number): number {
  return weekday * MINUTES_PER_DAY + minuteOfDay;
}

function computePhase(
  firstObservedAt: string,
  observations: readonly PatrolLandingObservation[],
  nowMs: number,
): "learning" | "adaptive" {
  if (observations.length === 0) return "learning";
  const firstMs = Date.parse(firstObservedAt);
  if (!Number.isFinite(firstMs)) return "learning";
  const elapsedDays = (nowMs - firstMs) / MS_PER_DAY;
  if (elapsedDays < PATROL_MIN_LEARNING_DAYS) {
    return "learning";
  }
  const distinctDates = new Set(observations.map((o) => o.bjtDate)).size;
  if (distinctDates >= PATROL_MIN_DISTINCT_DAY_OBSERVATIONS) {
    return "adaptive";
  }
  if (elapsedDays >= PATROL_FULL_LEARNING_DAYS && observations.length >= 1) {
    return "adaptive";
  }
  return "learning";
}

function extractLearnedWeekdays(observations: readonly PatrolLandingObservation[]): number[] {
  return [...new Set(observations.map((o) => o.bjtWeekday))].sort((a, b) => a - b);
}

export function parsePatrolRhythmProfiles(raw: string | null | undefined): PatrolRhythmProfileMap {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: PatrolRhythmProfileMap = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      const firstObservedAt =
        typeof rec.firstObservedAt === "string" && Number.isFinite(Date.parse(rec.firstObservedAt))
          ? rec.firstObservedAt
          : null;
      if (!firstObservedAt) continue;
      const lastCheckedAt =
        typeof rec.lastCheckedAt === "string" && Number.isFinite(Date.parse(rec.lastCheckedAt))
          ? rec.lastCheckedAt
          : null;
      const rawObs = Array.isArray(rec.observations) ? rec.observations : [];
      const observations: PatrolLandingObservation[] = [];
      for (const item of rawObs) {
        if (!item || typeof item !== "object") continue;
        const o = item as Record<string, unknown>;
        if (
          typeof o.episodeCode === "string" &&
          typeof o.landedAt === "string" &&
          Number.isFinite(Date.parse(o.landedAt)) &&
          typeof o.bjtWeekday === "number" &&
          Number.isInteger(o.bjtWeekday) &&
          o.bjtWeekday >= 0 &&
          o.bjtWeekday <= 6 &&
          typeof o.bjtMinuteOfDay === "number" &&
          Number.isInteger(o.bjtMinuteOfDay) &&
          o.bjtMinuteOfDay >= 0 &&
          o.bjtMinuteOfDay < MINUTES_PER_DAY
        ) {
          const bjtDate =
            typeof o.bjtDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.bjtDate)
              ? o.bjtDate
              : toBeijingDayParts(new Date(o.landedAt)).dateStr;
          observations.push({
            episodeCode: o.episodeCode,
            landedAt: o.landedAt,
            bjtWeekday: o.bjtWeekday,
            bjtMinuteOfDay: o.bjtMinuteOfDay,
            bjtDate,
          });
        }
      }
      const trimmedObs = observations.slice(-PATROL_MAX_OBSERVATIONS_PER_SEASON);
      const phase = rec.phase === "adaptive" ? "adaptive" : "learning";
      out[key] = {
        trackedSeasonId: key,
        firstObservedAt,
        lastCheckedAt,
        observations: trimmedObs,
        learnedWeekdays: extractLearnedWeekdays(trimmedObs),
        phase,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function serializePatrolRhythmProfiles(profiles: PatrolRhythmProfileMap): string {
  return JSON.stringify(profiles);
}

/** Record a real patrol landing for a season, deduplicating by episodeCode and keeping
 *  a rolling window of the latest observations. Pure: returns a new map. */
export function recordPatrolLandingObservation(
  profiles: PatrolRhythmProfileMap,
  input: {
    trackedSeasonId: string;
    episodeCode: string;
    landedAt: string;
    nowMs?: number;
  },
): PatrolRhythmProfileMap {
  const landedMs = Date.parse(input.landedAt);
  if (!Number.isFinite(landedMs)) return profiles;
  const nowMs = input.nowMs ?? landedMs;
  const parts = toBeijingDayParts(new Date(landedMs));
  const existing = profiles[input.trackedSeasonId];
  const firstObservedAt =
    existing && Date.parse(existing.firstObservedAt) <= landedMs
      ? existing.firstObservedAt
      : input.landedAt;

  const filtered = (existing?.observations ?? []).filter(
    (o) => o.episodeCode !== input.episodeCode,
  );
  const nextObs: PatrolLandingObservation[] = [
    ...filtered,
    {
      episodeCode: input.episodeCode,
      landedAt: input.landedAt,
      bjtWeekday: parts.weekday,
      bjtMinuteOfDay: parts.minuteOfDay,
      bjtDate: parts.dateStr,
    },
  ]
    .sort((a, b) => Date.parse(a.landedAt) - Date.parse(b.landedAt))
    .slice(-PATROL_MAX_OBSERVATIONS_PER_SEASON);

  return {
    ...profiles,
    [input.trackedSeasonId]: {
      trackedSeasonId: input.trackedSeasonId,
      firstObservedAt,
      lastCheckedAt: existing?.lastCheckedAt ?? null,
      observations: nextObs,
      learnedWeekdays: extractLearnedWeekdays(nextObs),
      phase: computePhase(firstObservedAt, nextObs, nowMs),
    },
  };
}

/** Stamp that a season was actively checked on this sweep (also initializes `firstObservedAt`
 *  when a new ongoing season enters patrol for the first time). Pure: returns a new map. */
export function markSeasonPatrolChecked(
  profiles: PatrolRhythmProfileMap,
  trackedSeasonId: string,
  checkedAtIso: string,
): PatrolRhythmProfileMap {
  const checkedMs = Date.parse(checkedAtIso);
  if (!Number.isFinite(checkedMs)) return profiles;
  const existing = profiles[trackedSeasonId];
  const firstObservedAt = existing?.firstObservedAt ?? checkedAtIso;
  const observations = existing?.observations ?? [];
  return {
    ...profiles,
    [trackedSeasonId]: {
      trackedSeasonId,
      firstObservedAt,
      lastCheckedAt: checkedAtIso,
      observations,
      learnedWeekdays: extractLearnedWeekdays(observations),
      phase: computePhase(firstObservedAt, observations, checkedMs),
    },
  };
}

/** True when `nowBjt` falls within `[obs - leadMinutes, obs + tailMinutes]` (modulo 1 week)
 *  of at least one recorded landing observation. */
export function isWithinLearnedLandingWindow(
  observations: readonly PatrolLandingObservation[],
  nowMs: number,
  options?: { leadMinutes?: number; tailMinutes?: number },
): boolean {
  if (observations.length === 0) return false;
  const lead = options?.leadMinutes ?? PATROL_WINDOW_LEAD_MINUTES;
  const tail = options?.tailMinutes ?? PATROL_WINDOW_TAIL_MINUTES;
  const nowParts = toBeijingDayParts(new Date(nowMs));
  const nowW = weekMinute(nowParts.weekday, nowParts.minuteOfDay);

  for (const obs of observations) {
    const obsW = weekMinute(obs.bjtWeekday, obs.bjtMinuteOfDay);
    // Signed shortest cyclic offset `now - obs` in (-MINUTES_PER_WEEK/2, +MINUTES_PER_WEEK/2]
    let diff = (nowW - obsW) % MINUTES_PER_WEEK;
    if (diff < 0) diff += MINUTES_PER_WEEK;
    if (diff > MINUTES_PER_WEEK / 2) diff -= MINUTES_PER_WEEK;
    if (diff >= -lead && diff <= tail) {
      return true;
    }
  }
  return false;
}

export type PatrolRhythmDecisionReason =
  | "special_watch"
  | "pending_missing"
  | "learning"
  | "in_learned_window"
  | "off_window_fallback_due"
  | "off_window_skipped";

export interface SeasonRhythmDecision {
  shouldCheck: boolean;
  reason: PatrolRhythmDecisionReason;
  phase: "learning" | "adaptive";
}

/** Decide whether a season should be patrolled on this interval tick.
 *  Never skips Special Watch titles, seasons with already-aired missing episodes,
 *  or seasons still inside their initial 7–14 day learning phase. */
export function computeSeasonRhythmDecision(
  profile: SeasonPatrolRhythmProfile | undefined,
  input: {
    nowMs: number;
    hasPendingMissing: boolean;
    isSpecialWatch: boolean;
    fallbackMinutes?: number;
  },
): SeasonRhythmDecision {
  const phase: "learning" | "adaptive" = profile
    ? computePhase(profile.firstObservedAt, profile.observations, input.nowMs)
    : "learning";

  if (input.isSpecialWatch) {
    return { shouldCheck: true, reason: "special_watch", phase };
  }
  if (input.hasPendingMissing) {
    return { shouldCheck: true, reason: "pending_missing", phase };
  }
  if (!profile || phase === "learning") {
    return { shouldCheck: true, reason: "learning", phase: "learning" };
  }
  if (isWithinLearnedLandingWindow(profile.observations, input.nowMs)) {
    return { shouldCheck: true, reason: "in_learned_window", phase: "adaptive" };
  }
  const fallbackMs = (input.fallbackMinutes ?? PATROL_OFF_WINDOW_FALLBACK_MINUTES) * 60_000;
  const lastCheckedMs = profile.lastCheckedAt ? Date.parse(profile.lastCheckedAt) : Number.NaN;
  if (!Number.isFinite(lastCheckedMs) || input.nowMs - lastCheckedMs >= fallbackMs) {
    return { shouldCheck: true, reason: "off_window_fallback_due", phase: "adaptive" };
  }
  return { shouldCheck: false, reason: "off_window_skipped", phase: "adaptive" };
}

/** Prune profiles for seasons that are no longer active/tracked so app_settings stays lean. */
export function pruneInactiveRhythmProfiles(
  profiles: PatrolRhythmProfileMap,
  activeSeasonIds: ReadonlySet<string>,
): PatrolRhythmProfileMap {
  const next: PatrolRhythmProfileMap = {};
  for (const [id, profile] of Object.entries(profiles)) {
    if (activeSeasonIds.has(id)) {
      next[id] = profile;
    }
  }
  return next;
}
