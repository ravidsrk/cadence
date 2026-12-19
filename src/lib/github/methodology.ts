/**
 * Versioned Cadence score specification, worked boundary examples, sensitivity
 * disclosures, and optional Weekly / Sustainable Rhythm alternative (#16).
 *
 * Single source of truth referenced by UI, docs, share cards, and public APIs.
 */
import { classifyTier, computeCadenceScore, type BoardTierId } from "./board.ts";
import { METRIC_VERSION, SCORE_FORMULA_ID } from "./provenance.ts";
import type { DayCount } from "./types.ts";

export const SCORE_FORMULA_VERSION = METRIC_VERSION;

export const CADENCE_SCORE_SPEC = {
  id: SCORE_FORMULA_ID,
  version: SCORE_FORMULA_VERSION,
  summary:
    "Observed GitHub contribution rhythm score (0–100). Measures shipping regularity, streak durability, log-scaled output, and anti-spike balance across the selected window. It is a transparent product heuristic — never a measure of code quality, employer performance, or AI productivity.",
  pillars: [
    {
      id: "consistency",
      label: "Consistency",
      maxPoints: 35,
      formula: "round((activeDays / windowDays) * 35)",
      notes: "Share of calendar days in the selected window with >= 1 observed contribution.",
    },
    {
      id: "streak",
      label: "Streak Durability",
      maxPoints: 25,
      formula:
        "round((min(1, currentStreak / min(windowDays, 45)) * 0.55 + min(1, longestStreak / min(windowDays, 90)) * 0.45) * 25)",
      notes: "Blends active run (55%) with longest sustained run (45%) inside the window.",
    },
    {
      id: "output",
      label: "Log Output",
      maxPoints: 25,
      formula: "round(min(1, log10(1 + (total / windowDays) * 12) / log10(121)) * 25)",
      notes: "Logarithmically damped daily rate so bulk dumps cannot dominate.",
    },
    {
      id: "rhythm",
      label: "Anti-Spike Rhythm",
      maxPoints: 15,
      formula:
        "round(clamp((1 - max(0, (bestDayCount / total) - maxAllowedSpike)) / 0.85, 0, 1) * 15)",
      notes:
        "Penalizes windows where a single day exceeds 65% (7d), 45% (30d), or 25% (90d/12m) of total volume.",
    },
  ],
  tiers: [
    { id: "apex" as BoardTierId, label: "Apex", minScore: 82, maxScore: 100 },
    { id: "diamond" as BoardTierId, label: "Diamond", minScore: 68, maxScore: 81 },
    { id: "gold" as BoardTierId, label: "Gold", minScore: 52, maxScore: 67 },
    { id: "silver" as BoardTierId, label: "Silver", minScore: 36, maxScore: 51 },
    { id: "bronze" as BoardTierId, label: "Bronze", minScore: 0, maxScore: 35 },
  ],
  sensitivity: [
    "Volume sensitivity: log scaling gives diminishing returns past ~10 contributions/day; doubling from 50/day to 100/day adds 0 extra points.",
    "Streak sensitivity: daily streaks reward consecutive calendar days including weekends. Developers who rest on weekends can inspect the Weekly / Sustainable Rhythm view, which evaluates active weeks rather than unbroken daily chains.",
    "Single-day spike sensitivity: importing a repo or merging a bulk migration in one day reduces Anti-Spike Rhythm points.",
    "Short-window sensitivity: 7D windows have lower streak/spike saturation thresholds (7d cap, 65% spike threshold) so sprint builders can be compared fairly within a week.",
    "Private visibility sensitivity: if a developer enables GitHub's 'Include private contributions on my profile', anonymous counts are included in calendar totals; otherwise only public activity is observed.",
  ],
} as const;

export type WorkedScoreExample = {
  id: string;
  label: string;
  description: string;
  input: {
    total: number;
    activeDays: number;
    windowDays: number;
    currentStreak: number;
    longestStreak: number;
    bestDayCount: number;
  };
  breakdown: ReturnType<typeof computeCadenceScore>;
  tier: string;
};

export function buildWorkedScoreExamples(): WorkedScoreExample[] {
  const cases = [
    {
      id: "weekday-maintainer",
      label: "Weekday maintainer (5d/wk, weekends off)",
      description:
        "Ships 5 days/week all year (260 active days, 2,080 contributions, 5d current streak, 5d longest streak, peak 22/day).",
      input: {
        total: 2080,
        activeDays: 260,
        windowDays: 365,
        currentStreak: 5,
        longestStreak: 5,
        bestDayCount: 22,
      },
    },
    {
      id: "daily-marathoner",
      label: "Daily open-source builder",
      description:
        "Active 330/365 days, 3,200 contributions, 60d live streak, 95d longest streak, peak 45/day.",
      input: {
        total: 3200,
        activeDays: 330,
        windowDays: 365,
        currentStreak: 60,
        longestStreak: 95,
        bestDayCount: 45,
      },
    },
    {
      id: "bulk-spike",
      label: "One-day bulk import",
      description:
        "1,000 contributions concentrated on a single day (950 on peak day, 5 active days in 365d).",
      input: {
        total: 1000,
        activeDays: 5,
        windowDays: 365,
        currentStreak: 1,
        longestStreak: 2,
        bestDayCount: 950,
      },
    },
    {
      id: "seven-day-sprint",
      label: "7D focused sprint",
      description:
        "Active 6 of the last 7 days with 54 contributions, 4d streak, peak 16.",
      input: {
        total: 54,
        activeDays: 6,
        windowDays: 7,
        currentStreak: 4,
        longestStreak: 4,
        bestDayCount: 16,
      },
    },
  ];
  return cases.map((c) => {
    const breakdown = computeCadenceScore(c.input);
    return {
      ...c,
      breakdown,
      tier: classifyTier(breakdown.total).label,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Weekly / Sustainable Rhythm alternative view (#16)                  */
/* ------------------------------------------------------------------ */

export type IsoWeekBucket = {
  weekKey: string; // YYYY-Www
  startDate: string; // Monday UTC YYYY-MM-DD
  endDate: string; // Sunday UTC YYYY-MM-DD
  daysObserved: number;
  activeDays: number;
  totalContributions: number;
  weekdayContributions: number;
  weekendContributions: number;
  meetsTarget: boolean;
};

export type WeeklyRhythmSummary = {
  targetDaysPerWeek: number;
  totalWeeks: number;
  activeWeeks: number;
  targetMetWeeks: number;
  weeklyConsistencyRatio: number; // activeWeeks / totalWeeks
  targetMetRatio: number; // targetMetWeeks / totalWeeks
  currentWeekStreak: number; // consecutive weeks meeting target ending current or prior week
  longestWeekStreak: number;
  weekendContributionShare: number; // 0..1
  averageActiveDaysPerWeek: number;
  weeks: IsoWeekBucket[];
  note: string;
};

/** Compute ISO-8601 week key (`YYYY-Www`) and Monday start date in UTC. */
export function isoWeekInfo(isoDate: string): {
  weekKey: string;
  weekStart: string;
  weekEnd: string;
  dayOfWeekMon0: number; // 0 = Mon .. 6 = Sun
} {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  const daySun0 = dt.getUTCDay();
  const dayMon0 = (daySun0 + 6) % 7;

  const monday = new Date(dt);
  monday.setUTCDate(dt.getUTCDate() - dayMon0);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);

  // Thursday of the ISO week determines the ISO week-year
  const thursday = new Date(monday);
  thursday.setUTCDate(monday.getUTCDate() + 3);
  const isoYear = thursday.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Mon0 = (jan4.getUTCDay() + 6) % 7;
  const week1Monday = new Date(jan4);
  week1Monday.setUTCDate(jan4.getUTCDate() - jan4Mon0);
  const weekNum =
    Math.floor((monday.getTime() - week1Monday.getTime()) / (7 * 86_400_000)) + 1;

  return {
    weekKey: `${isoYear}-W${String(weekNum).padStart(2, "0")}`,
    weekStart: monday.toISOString().slice(0, 10),
    weekEnd: sunday.toISOString().slice(0, 10),
    dayOfWeekMon0: dayMon0,
  };
}

/**
 * Evaluate sustainable weekly shipping rhythm so developers who take weekends
 * or rest days off are not penalized by daily-streak pressure (#16).
 */
export function computeWeeklyRhythm(
  days: DayCount[],
  opts?: { targetDaysPerWeek?: number },
): WeeklyRhythmSummary {
  const targetDaysPerWeek = Math.min(7, Math.max(1, Math.round(opts?.targetDaysPerWeek ?? 3)));
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  const map = new Map<string, IsoWeekBucket>();

  let totalWeekday = 0;
  let totalWeekend = 0;

  for (const day of sorted) {
    const info = isoWeekInfo(day.date);
    let bucket = map.get(info.weekKey);
    if (!bucket) {
      bucket = {
        weekKey: info.weekKey,
        startDate: info.weekStart,
        endDate: info.weekEnd,
        daysObserved: 0,
        activeDays: 0,
        totalContributions: 0,
        weekdayContributions: 0,
        weekendContributions: 0,
        meetsTarget: false,
      };
      map.set(info.weekKey, bucket);
    }
    bucket.daysObserved += 1;
    bucket.totalContributions += day.count;
    if (day.count > 0) bucket.activeDays += 1;
    if (info.dayOfWeekMon0 >= 5) {
      bucket.weekendContributions += day.count;
      totalWeekend += day.count;
    } else {
      bucket.weekdayContributions += day.count;
      totalWeekday += day.count;
    }
  }

  const weeks = [...map.values()].sort((a, b) =>
    a.startDate.localeCompare(b.startDate),
  );
  for (const w of weeks) {
    w.meetsTarget = w.activeDays >= targetDaysPerWeek;
  }

  let longestWeekStreak = 0;
  let running = 0;
  for (const w of weeks) {
    if (w.meetsTarget) {
      running += 1;
      if (running > longestWeekStreak) longestWeekStreak = running;
    } else {
      running = 0;
    }
  }

  // Current week streak: allow the in-progress last week to still be building
  let currentWeekStreak = 0;
  if (weeks.length > 0) {
    const lastIdx = weeks.length - 1;
    const startIdx = weeks[lastIdx]!.meetsTarget ? lastIdx : lastIdx - 1;
    for (let i = startIdx; i >= 0; i--) {
      if (weeks[i]!.meetsTarget) currentWeekStreak += 1;
      else break;
    }
  }

  const totalWeeks = weeks.length;
  const activeWeeks = weeks.filter((w) => w.activeDays > 0).length;
  const targetMetWeeks = weeks.filter((w) => w.meetsTarget).length;
  const totalContribs = totalWeekday + totalWeekend;
  const sumActiveDays = weeks.reduce((s, w) => s + w.activeDays, 0);

  return {
    targetDaysPerWeek,
    totalWeeks,
    activeWeeks,
    targetMetWeeks,
    weeklyConsistencyRatio: totalWeeks > 0 ? activeWeeks / totalWeeks : 0,
    targetMetRatio: totalWeeks > 0 ? targetMetWeeks / totalWeeks : 0,
    currentWeekStreak,
    longestWeekStreak,
    weekendContributionShare: totalContribs > 0 ? totalWeekend / totalContribs : 0,
    averageActiveDaysPerWeek:
      totalWeeks > 0 ? Number((sumActiveDays / totalWeeks).toFixed(2)) : 0,
    weeks,
    note: `Weekly rhythm counts ISO weeks (Mon–Sun UTC) with at least ${targetDaysPerWeek} active day${targetDaysPerWeek === 1 ? "" : "s"}, so taking weekends or rest days does not break your streak.`,
  };
}
