import { describe, expect, it } from "vitest";
import {
  computeSeasonRhythmDecision,
  isWithinLearnedLandingWindow,
  markSeasonPatrolChecked,
  parsePatrolRhythmProfiles,
  pruneInactiveRhythmProfiles,
  recordPatrolLandingObservation,
  serializePatrolRhythmProfiles,
  toBeijingDayParts,
} from "../src/patrol-rhythm.js";

describe("patrol-rhythm (adaptive learning patrol)", () => {
  it("computes Beijing Time (UTC+8) weekday and minuteOfDay independent of host TZ", () => {
    // 2026-12-21 11:10 UTC == 2026-12-21 19:10 BJT (Monday = 1)
    const mon = toBeijingDayParts(new Date("2026-12-21T11:10:00.000Z"));
    expect(mon).toEqual({ weekday: 1, minuteOfDay: 19 * 60 + 10, dateStr: "2026-12-21" });

    // 2026-12-20 17:30 UTC == 2026-12-21 01:30 BJT (crosses midnight UTC -> Monday BJT)
    const cross = toBeijingDayParts(new Date("2026-12-20T17:30:00.000Z"));
    expect(cross).toEqual({ weekday: 1, minuteOfDay: 90, dateStr: "2026-12-21" });
  });

  it("stays in learning phase for at least 7 days even with multiple drops (captures Fri+Sat variety shows)", () => {
    let profiles = markSeasonPatrolChecked({}, "tmdb_tv_257161_s3", "2026-12-18T10:00:00.000Z");
    // Friday 20:00 BJT and Saturday 20:00 BJT drops inside week 1
    profiles = recordPatrolLandingObservation(profiles, {
      trackedSeasonId: "tmdb_tv_257161_s3",
      episodeCode: "S03E03",
      landedAt: "2026-12-18T12:00:00.000Z", // Fri 20:00 BJT
    });
    profiles = recordPatrolLandingObservation(profiles, {
      trackedSeasonId: "tmdb_tv_257161_s3",
      episodeCode: "S03E04",
      landedAt: "2026-12-19T12:00:00.000Z", // Sat 20:00 BJT
    });

    // Day 3 (Tue 14:00 BJT): still in first 7 days -> must remain learning & check
    const tueWeek1 = Date.parse("2026-12-22T06:00:00.000Z");
    const d1 = computeSeasonRhythmDecision(profiles["tmdb_tv_257161_s3"], {
      nowMs: tueWeek1,
      hasPendingMissing: false,
      isSpecialWatch: false,
    });
    expect(d1).toEqual({ shouldCheck: true, reason: "learning", phase: "learning" });

    // Day 8 (Tue 14:00 BJT): >=7 days AND >=2 distinct release days -> switches to adaptive!
    profiles = markSeasonPatrolChecked(profiles, "tmdb_tv_257161_s3", "2026-12-29T05:00:00.000Z");
    const tueWeek2 = Date.parse("2026-12-29T06:00:00.000Z"); // 1h after lastChecked
    const d2 = computeSeasonRhythmDecision(profiles["tmdb_tv_257161_s3"], {
      nowMs: tueWeek2,
      hasPendingMissing: false,
      isSpecialWatch: false,
    });
    expect(d2).toEqual({ shouldCheck: false, reason: "off_window_skipped", phase: "adaptive" });
  });

  it("checks inside [-2h, +8h] learned window (including midnight wrap) and falls back every 12h outside", () => {
    // Weekly show observed landing Mon 22:00 BJT (= 14:00 UTC), observed for >14 days
    let profiles = markSeasonPatrolChecked({}, "tmdb_tv_101172_s1", "2026-12-01T00:00:00.000Z");
    profiles = recordPatrolLandingObservation(profiles, {
      trackedSeasonId: "tmdb_tv_101172_s1",
      episodeCode: "S01E254",
      landedAt: "2026-12-14T14:00:00.000Z", // Mon 22:00 BJT
    });
    profiles = markSeasonPatrolChecked(profiles, "tmdb_tv_101172_s1", "2026-12-21T11:30:00.000Z");

    const prof = profiles["tmdb_tv_101172_s1"]!;
    // Mon 20:05 BJT (1h55m before 22:00 BJT) -> inside [-2h, +8h]
    expect(
      computeSeasonRhythmDecision(prof, {
        nowMs: Date.parse("2026-12-21T12:05:00.000Z"),
        hasPendingMissing: false,
        isSpecialWatch: false,
      }),
    ).toEqual({ shouldCheck: true, reason: "in_learned_window", phase: "adaptive" });

    // Tue 05:30 BJT (+7h30m after Mon 22:00 BJT, wraps across midnight) -> still inside window
    expect(
      isWithinLearnedLandingWindow(prof.observations, Date.parse("2026-12-21T21:30:00.000Z")),
    ).toBe(true);

    // Wed 12:00 BJT -> outside window; checked 2h ago -> skipped
    const checkedWed10 = markSeasonPatrolChecked(profiles, "tmdb_tv_101172_s1", "2026-12-23T02:00:00.000Z");
    expect(
      computeSeasonRhythmDecision(checkedWed10["tmdb_tv_101172_s1"], {
        nowMs: Date.parse("2026-12-23T04:00:00.000Z"),
        hasPendingMissing: false,
        isSpecialWatch: false,
      }),
    ).toEqual({ shouldCheck: false, reason: "off_window_skipped", phase: "adaptive" });

    // Wed 22:30 BJT (12.5h since lastChecked) -> safety fallback triggers!
    expect(
      computeSeasonRhythmDecision(checkedWed10["tmdb_tv_101172_s1"], {
        nowMs: Date.parse("2026-12-23T14:30:00.000Z"),
        hasPendingMissing: false,
        isSpecialWatch: false,
      }),
    ).toEqual({ shouldCheck: true, reason: "off_window_fallback_due", phase: "adaptive" });
  });

  it("never skips seasons with pending missing episodes or Special Watch even outside learned window", () => {
    let profiles = markSeasonPatrolChecked({}, "tmdb_tv_101172_s1", "2026-12-01T00:00:00.000Z");
    profiles = recordPatrolLandingObservation(profiles, {
      trackedSeasonId: "tmdb_tv_101172_s1",
      episodeCode: "S01E254",
      landedAt: "2026-12-14T11:00:00.000Z", // Mon 19:00 BJT
    });
    profiles = markSeasonPatrolChecked(profiles, "tmdb_tv_101172_s1", "2026-12-23T03:00:00.000Z");
    const wedOffWindow = Date.parse("2026-12-23T04:00:00.000Z");

    expect(
      computeSeasonRhythmDecision(profiles["tmdb_tv_101172_s1"], {
        nowMs: wedOffWindow,
        hasPendingMissing: true,
        isSpecialWatch: false,
      }),
    ).toEqual({ shouldCheck: true, reason: "pending_missing", phase: "adaptive" });

    expect(
      computeSeasonRhythmDecision(profiles["tmdb_tv_101172_s1"], {
        nowMs: wedOffWindow,
        hasPendingMissing: false,
        isSpecialWatch: true,
      }),
    ).toEqual({ shouldCheck: true, reason: "special_watch", phase: "adaptive" });
  });

  it("round-trips profiles via JSON, deduplicates episodeCode, and prunes inactive seasons", () => {
    let profiles = recordPatrolLandingObservation({}, {
      trackedSeasonId: "s1",
      episodeCode: "S01E01",
      landedAt: "2026-12-21T11:10:00.000Z",
    });
    profiles = recordPatrolLandingObservation(profiles, {
      trackedSeasonId: "s1",
      episodeCode: "S01E01",
      landedAt: "2026-12-21T11:15:00.000Z",
    });
    profiles = recordPatrolLandingObservation(profiles, {
      trackedSeasonId: "s2",
      episodeCode: "S01E01",
      landedAt: "2026-12-21T12:00:00.000Z",
    });
    const parsed = parsePatrolRhythmProfiles(serializePatrolRhythmProfiles(profiles));
    expect(parsed["s1"]?.observations).toHaveLength(1);
    expect(parsed["s1"]?.learnedWeekdays).toEqual([1]);

    const pruned = pruneInactiveRhythmProfiles(parsed, new Set(["s1"]));
    expect(Object.keys(pruned)).toEqual(["s1"]);
  });
});
