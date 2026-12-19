/**
 * Deterministic source-linked weekly recap & personal change builder (#19).
 *
 * Every headline traces directly to observed dates/events and a visible UTC
 * reporting interval. Incomplete weeks and missing baselines are labeled
 * explicitly — never fabricated. Rest days are respected as healthy balance.
 */
import { escapeXml } from "./layout.ts";
import { isoWeekInfo } from "./methodology.ts";
import type { ContributionPortfolio } from "./portfolio.ts";
import { METRIC_VERSION } from "./provenance.ts";
import type { CalendarPayload, DayCount } from "./types.ts";
import { profilePath } from "./username.ts";

export type WeeklyRecapHeadline = {
  id: string;
  text: string;
  evidenceLabel: string;
  evidenceUrl: string;
};

export type WeeklyRecapPeriod = {
  weekKey: string; // YYYY-Www
  startDate: string; // Mon UTC
  endDate: string; // Sun UTC
  daysObserved: number;
  isIncomplete: boolean;
  totalContributions: number;
  activeDays: number;
  restDays: number;
  bestDay: { date: string; count: number } | null;
  days: DayCount[];
};

export type WeeklyRecap = {
  username: string;
  displayName: string;
  metricVersion: string;
  asOf: string;
  period: WeeklyRecapPeriod;
  priorPeriod: WeeklyRecapPeriod | null;
  delta: {
    contributions: number | null;
    contributionsPct: number | null;
    activeDays: number | null;
    comparable: boolean;
    note: string;
  };
  milestones: string[];
  headlines: WeeklyRecapHeadline[];
  portfolioSummary: {
    prsMerged: number | null;
    reviewsSubmitted: number | null;
    issuesParticipated: number | null;
    releasesPublished: number | null;
    reposTouched: string[];
  } | null;
  rankContext: {
    currentRank: number | null;
    priorRank: number | null;
    rankDelta: number | null;
    snapshotDate: string | null;
  } | null;
};

function isoShift(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function buildPeriod(
  weekKey: string,
  startDate: string,
  endDate: string,
  byDate: Map<string, DayCount>,
  today: string,
): WeeklyRecapPeriod | null {
  const days: DayCount[] = [];
  let observed = 0;
  for (let i = 0; i < 7; i++) {
    const iso = isoShift(startDate, i);
    const found = byDate.get(iso);
    if (found) {
      observed += 1;
      days.push(found);
    } else if (iso <= today) {
      days.push({ date: iso, count: 0, level: 0 });
    }
  }
  if (observed === 0) return null;

  let total = 0;
  let activeDays = 0;
  let bestDay: { date: string; count: number } | null = null;
  for (const d of days) {
    total += d.count;
    if (d.count > 0) {
      activeDays += 1;
      if (!bestDay || d.count > bestDay.count) {
        bestDay = { date: d.date, count: d.count };
      }
    }
  }
  const isIncomplete = endDate > today || observed < 7;
  return {
    weekKey,
    startDate,
    endDate,
    daysObserved: observed,
    isIncomplete,
    totalContributions: total,
    activeDays,
    restDays: Math.max(0, days.length - activeDays),
    bestDay,
    days,
  };
}

/** Resolve the Monday UTC start date for a `YYYY-Www` ISO week string. */
export function mondayFromIsoWeek(weekKey: string): string | null {
  const m = weekKey.trim().match(/^(\d{4})-W(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (year < 2008 || year > 2100 || week < 1 || week > 53) return null;
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Mon0 = (jan4.getUTCDay() + 6) % 7;
  const week1Monday = new Date(jan4);
  week1Monday.setUTCDate(jan4.getUTCDate() - jan4Mon0);
  const target = new Date(week1Monday);
  target.setUTCDate(week1Monday.getUTCDate() + (week - 1) * 7);
  return target.toISOString().slice(0, 10);
}

export function buildWeeklyRecap(input: {
  calendar: CalendarPayload;
  today: string;
  weekKey?: string;
  portfolio?: ContributionPortfolio | null;
  rankContext?: WeeklyRecap["rankContext"];
}): WeeklyRecap {
  const { calendar, today } = input;
  const login = calendar.profile.login;
  const userBase = profilePath(login);
  const byDate = new Map<string, DayCount>();
  for (const d of calendar.days) byDate.set(d.date, d);

  // Pick requested ISO week, or default to the latest complete ISO week if today isn't Sunday, else current week
  const todayInfo = isoWeekInfo(today);
  let targetStart = input.weekKey ? mondayFromIsoWeek(input.weekKey) : null;
  if (!targetStart) {
    // Prefer the most recent complete week if today is Mon/Tue with few days; otherwise current week
    targetStart =
      todayInfo.dayOfWeekMon0 <= 1
        ? isoShift(todayInfo.weekStart, -7)
        : todayInfo.weekStart;
  }
  const targetInfo = isoWeekInfo(targetStart);
  const priorStart = isoShift(targetInfo.weekStart, -7);
  const priorInfo = isoWeekInfo(priorStart);

  const period: WeeklyRecapPeriod =
    buildPeriod(
      targetInfo.weekKey,
      targetInfo.weekStart,
      targetInfo.weekEnd,
      byDate,
      today,
    ) ?? {
      weekKey: targetInfo.weekKey,
      startDate: targetInfo.weekStart,
      endDate: targetInfo.weekEnd,
      daysObserved: 0,
      isIncomplete: true,
      totalContributions: 0,
      activeDays: 0,
      restDays: 0,
      bestDay: null,
      days: [],
    };

  const priorPeriod = buildPeriod(
    priorInfo.weekKey,
    priorInfo.weekStart,
    priorInfo.weekEnd,
    byDate,
    today,
  );

  // Compute honest comparable delta (do not fabricate a baseline if prior week wasn't observed)
  let delta: WeeklyRecap["delta"];
  if (!priorPeriod || priorPeriod.daysObserved === 0) {
    delta = {
      contributions: null,
      contributionsPct: null,
      activeDays: null,
      comparable: false,
      note: `Prior week (${priorInfo.weekKey}) had no observed days in this calendar window; baseline omitted.`,
    };
  } else {
    const diff = period.totalContributions - priorPeriod.totalContributions;
    const pct =
      priorPeriod.totalContributions > 0
        ? Math.round((diff / priorPeriod.totalContributions) * 100)
        : null;
    const activeDiff = period.activeDays - priorPeriod.activeDays;
    const comparable = !period.isIncomplete && !priorPeriod.isIncomplete;
    delta = {
      contributions: diff,
      contributionsPct: pct,
      activeDays: activeDiff,
      comparable,
      note: comparable
        ? `Compared with ${priorPeriod.weekKey} (${priorPeriod.startDate} – ${priorPeriod.endDate}).`
        : `${period.weekKey} is still in progress (${period.daysObserved}/7 UTC days observed); comparing against ${priorPeriod.weekKey}.`,
    };
  }

  // Sustainable, non-guilt milestones (#19)
  const milestones: string[] = [];
  if (period.activeDays >= 4 && period.restDays >= 1) {
    milestones.push(
      `Balanced pace: shipped on ${period.activeDays} days with ${period.restDays} rest day${period.restDays === 1 ? "" : "s"}.`,
    );
  } else if (period.activeDays === 7) {
    milestones.push("Active all 7 UTC days this week.");
  } else if (period.activeDays > 0) {
    milestones.push(
      `Logged observed contributions on ${period.activeDays} day${period.activeDays === 1 ? "" : "s"} this week.`,
    );
  } else {
    milestones.push("Quiet week on the public calendar — rest and offline work are normal.");
  }

  if (delta.contributions !== null && delta.contributions > 0 && priorPeriod && priorPeriod.totalContributions > 0) {
    milestones.push(
      `+${delta.contributions} more contributions than ${priorPeriod.weekKey}.`,
    );
  }

  // Source-linked headlines (EVERY headline cites a concrete day/event URL)
  const headlines: WeeklyRecapHeadline[] = [];
  if (period.bestDay) {
    headlines.push({
      id: "peak-day",
      text: `Peak shipping day was ${period.bestDay.date} with ${period.bestDay.count.toLocaleString("en-IN")} observed contribution${period.bestDay.count === 1 ? "" : "s"}.`,
      evidenceLabel: `Inspect ${period.bestDay.date}`,
      evidenceUrl: `${userBase}?d=${period.bestDay.date}`,
    });
  }
  headlines.push({
    id: "week-total",
    text: `${period.totalContributions.toLocaleString("en-IN")} contributions across ${period.activeDays} active day${period.activeDays === 1 ? "" : "s"} during ${period.weekKey} (${period.startDate} to ${period.endDate} UTC).`,
    evidenceLabel: `Open ${period.endDate <= today ? period.endDate : today}`,
    evidenceUrl: `${userBase}?d=${period.endDate <= today ? period.endDate : today}`,
  });

  // Filter portfolio items falling within this ISO week
  let portfolioSummary: WeeklyRecap["portfolioSummary"] = null;
  if (input.portfolio) {
    const inWeek = input.portfolio.items.filter((item) => {
      const d = item.occurredAt.slice(0, 10);
      return d >= period.startDate && d <= period.endDate;
    });
    const mergedInWeek = inWeek.filter((i) => i.kind === "pr_merged");
    const reviewsInWeek = inWeek.filter((i) => i.kind === "review");
    const issuesInWeek = inWeek.filter((i) => i.kind === "issue");
    const releasesInWeek = inWeek.filter((i) => i.kind === "release");
    const reposTouched = Array.from(new Set(inWeek.map((i) => i.repo))).slice(0, 8);

    portfolioSummary = {
      prsMerged: mergedInWeek.length,
      reviewsSubmitted: reviewsInWeek.length,
      issuesParticipated: issuesInWeek.length,
      releasesPublished: releasesInWeek.length,
      reposTouched,
    };

    if (mergedInWeek[0]) {
      headlines.push({
        id: "pr-merged",
        text: `Merged ${mergedInWeek.length} public PR${mergedInWeek.length === 1 ? "" : "s"}, including "${mergedInWeek[0].title}" in ${mergedInWeek[0].repo}.`,
        evidenceLabel: `View PR in ${mergedInWeek[0].repo}`,
        evidenceUrl: mergedInWeek[0].htmlUrl,
      });
    }
    if (reviewsInWeek[0]) {
      headlines.push({
        id: "review-given",
        text: `Submitted ${reviewsInWeek.length} public code review${reviewsInWeek.length === 1 ? "" : "s"}, including ${reviewsInWeek[0].repo}.`,
        evidenceLabel: `View review in ${reviewsInWeek[0].repo}`,
        evidenceUrl: reviewsInWeek[0].htmlUrl,
      });
    }
    if (releasesInWeek[0]) {
      headlines.push({
        id: "release-shipped",
        text: `Published release "${releasesInWeek[0].title}" in ${releasesInWeek[0].repo}.`,
        evidenceLabel: `View release`,
        evidenceUrl: releasesInWeek[0].htmlUrl,
      });
    }
  }

  return {
    username: login,
    displayName: calendar.profile.name || login,
    metricVersion: calendar.provenance?.metricVersion ?? METRIC_VERSION,
    asOf: calendar.provenance?.observedAt ?? `${today}T00:00:00Z`,
    period,
    priorPeriod,
    delta,
    milestones,
    headlines,
    portfolioSummary,
    rankContext: input.rankContext ?? null,
  };
}

/** Deterministic Weekly Recap SVG share card (#19). Never includes watchlists or private data. */
export function weeklyRecapCardSvg(recap: WeeklyRecap): string {
  const width = 1200;
  const height = 630;
  const maxDay = Math.max(1, ...recap.period.days.map((d) => d.count));
  const bars = recap.period.days
    .map((day, i) => {
      const x = 64 + i * 154;
      const h = day.count > 0 ? Math.max(18, Math.round((day.count / maxDay) * 180)) : 6;
      const y = 460 - h;
      const fill = day.count > 0 ? "#7ecfa5" : "#1b1e23";
      const label = day.date.slice(5);
      return `<g>
        <rect x="${x}" y="${y}" width="112" height="${h}" rx="10" fill="${fill}"/>
        <text x="${x + 56}" y="${y - 10}" text-anchor="middle" fill="#ece9e2" font-size="18" font-family="ui-monospace, monospace">${day.count}</text>
        <text x="${x + 56}" y="492" text-anchor="middle" fill="#96948d" font-size="14" font-family="ui-monospace, monospace">${escapeXml(label)}</text>
      </g>`;
    })
    .join("");

  const deltaLabel =
    recap.delta.contributions !== null
      ? `${recap.delta.contributions >= 0 ? "+" : ""}${recap.delta.contributions} vs ${recap.priorPeriod?.weekKey ?? "prior"}`
      : "No prior week baseline";
  const statusTag = recap.period.isIncomplete ? "IN PROGRESS" : "COMPLETE WEEK";
  const label = `${recap.username} weekly recap ${recap.period.weekKey}: ${recap.period.totalContributions} contributions across ${recap.period.activeDays} active days`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(label)}">
  <title>${escapeXml(label)}</title>
  <rect width="${width}" height="${height}" fill="#0b0c0e"/>
  <text x="64" y="64" fill="#7ecfa5" font-size="15" font-weight="600" font-family="ui-monospace, monospace">CADENCE WEEKLY RECAP · ${escapeXml(recap.period.weekKey)} · ${statusTag}</text>
  <text x="64" y="122" fill="#ece9e2" font-size="44" font-weight="700" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXml(recap.displayName)}</text>
  <text x="64" y="158" fill="#96948d" font-size="18" font-family="ui-monospace, monospace">@${escapeXml(recap.username)} · ${escapeXml(recap.period.startDate)} – ${escapeXml(recap.period.endDate)} UTC</text>

  <g transform="translate(64 188)">
    <rect x="0" y="0" width="340" height="82" rx="14" fill="#121417" stroke="#24272d"/>
    <text x="20" y="28" fill="#96948d" font-size="12" font-family="ui-sans-serif, sans-serif">CONTRIBUTIONS</text>
    <text x="20" y="64" fill="#7ecfa5" font-size="32" font-weight="600" font-family="ui-monospace, monospace">${recap.period.totalContributions.toLocaleString("en-IN")}</text>

    <rect x="364" y="0" width="340" height="82" rx="14" fill="#121417" stroke="#24272d"/>
    <text x="384" y="28" fill="#96948d" font-size="12" font-family="ui-sans-serif, sans-serif">ACTIVE / REST DAYS</text>
    <text x="384" y="64" fill="#ece9e2" font-size="32" font-weight="600" font-family="ui-monospace, monospace">${recap.period.activeDays}d / ${recap.period.restDays}d</text>

    <rect x="728" y="0" width="344" height="82" rx="14" fill="#121417" stroke="#24272d"/>
    <text x="748" y="28" fill="#96948d" font-size="12" font-family="ui-sans-serif, sans-serif">WEEK-OVER-WEEK</text>
    <text x="748" y="62" fill="#ece9e2" font-size="22" font-weight="600" font-family="ui-monospace, monospace">${escapeXml(deltaLabel)}</text>
  </g>

  ${bars}

  <text x="64" y="578" fill="#96948d" font-size="14" font-family="ui-monospace, monospace">git-cadence.grok.me${escapeXml(profilePath(recap.username))}/week?w=${escapeXml(recap.period.weekKey)}</text>
  <text x="1136" y="578" text-anchor="end" fill="#7ecfa5" font-size="13" font-family="ui-monospace, monospace">metric ${escapeXml(recap.metricVersion)} · observed ${escapeXml(recap.asOf.slice(0, 10))}</text>
</svg>`;
}
