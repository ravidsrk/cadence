import type { ProvenanceMetadata } from "./provenance.ts";

export type DayCount = {
  date: string;
  count: number;
  level: number;
};

export type GithubProfile = {
  login: string;
  name: string | null;
  avatarUrl: string;
  htmlUrl: string;
  bio: string | null;
  githubUserId?: number | null;
};

export type CalendarStats = {
  total: number;
  today: number;
  week: number;
  currentStreak: number;
  longestStreak: number;
  longestStreakRange?: { start: string; end: string } | null;
  bestDay: { date: string; count: number } | null;
  activeDays: number;
  priorTotal?: number | null;
  priorPeriodLabel?: string | null;
};

export type CalendarPayload = {
  username: string;
  profile: GithubProfile;
  range: { from: string; to: string };
  days: DayCount[];
  stats: CalendarStats;
  provenance?: ProvenanceMetadata;
};

export type DayCommit = {
  sha: string;
  message: string;
  htmlUrl: string;
  repo: string;
  authoredAt: string;
  authorName: string;
};

export type DayPull = {
  number: number;
  title: string;
  htmlUrl: string;
  repo: string;
  mergedAt: string;
  role: "opened" | "merged";
};

export type DayCommitsPayload = {
  date: string;
  total: number;
  publicTotal: number;
  privateTotal: number;
  incomplete: boolean;
  commits: DayCommit[];
  commitsError?: string;
  mergedTotal: number;
  mergedPublicTotal?: number;
  mergedPrivateTotal?: number;
  openedPrsTotal: number;
  mergedIncomplete: boolean;
  merged: DayPull[];
  mergedError?: string;
  provenance?: ProvenanceMetadata;
};

export type GithubFnError = {
  error: string;
  code: "not_found" | "organization" | "rate_limit" | "unavailable";
  staleCalendar?: CalendarPayload;
  staleUpdatedAt?: number;
};

export function isGithubFnError(value: unknown): value is GithubFnError {
  return (
    !!value &&
    typeof value === "object" &&
    "error" in value &&
    "code" in value &&
    typeof (value as GithubFnError).error === "string"
  );
}

export type CalendarLoaderData = {
  today: string;
  username: string;
  calendar: CalendarPayload | GithubFnError;
  commits: DayCommitsPayload | GithubFnError;
};

export type LanguageMixItem = {
  language: string;
  repos: number;
};

export type ActivitySplit = {
  pullRequests: number;
  commits: number;
};

export function cadenceError(
  message: string,
  code: GithubFnError["code"] = "not_found",
): GithubFnError {
  return { error: message, code };
}

