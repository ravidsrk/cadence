import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { z } from "zod";
import { isValidIsoDate, USERNAME_PATTERN } from "./username";
import type {
  ActivitySplit,
  CalendarPayload,
  DayCommitsPayload,
  GithubFnError,
  LanguageMixItem,
} from "./types";

const usernameSchema = z
  .string()
  .trim()
  .min(1)
  .max(39)
  .regex(USERNAME_PATTERN);

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => isValidIsoDate(s), "Invalid calendar date");

export const getCalendar = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: usernameSchema,
        year: z.number().int().min(2008).max(2100).optional(),
        today: isoDateSchema,
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<CalendarPayload | GithubFnError> => {
    const { fetchCalendar } = await import("./fetch.server");
    const result = await fetchCalendar(data);
    if (!("error" in result) && !data.year) {
      void import("./board.server")
        .then(({ autoSyncBoardProfile }) =>
          autoSyncBoardProfile(result, data.today),
        )
        .catch(() => {});
    }
    return result;
  });

export const getCachedCalendarOnly = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: usernameSchema,
        year: z.number().int().min(2008).max(2100).optional(),
        today: isoDateSchema,
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<CalendarPayload | null> => {
    const { getCachedCalendar } = await import("./fetch.server");
    return getCachedCalendar(data);
  });

export const getDayCommits = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: usernameSchema,
        date: isoDateSchema,
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<DayCommitsPayload | GithubFnError> => {
    const { fetchDayCommits } = await import("./fetch.server");
    return fetchDayCommits(data);
  });

export const getBoard = createServerFn({ method: "GET" })
  .validator((data: unknown) =>
    z
      .object({
        sort: z
          .enum([
            "score",
            "peak",
            "day",
            "streak",
            "consistency",
            "volume",
            "active",
            "momentum",
          ])
          .optional(),
        window: z.enum(["7d", "30d", "90d", "12m"]).optional(),
        date: isoDateSchema.optional(),
        cohort: z.string().trim().max(40).optional(),
        archetype: z
          .enum([
            "relentless",
            "surging",
            "marathoner",
            "high-output",
            "peak-striker",
            "steady",
          ])
          .optional(),
        q: z.string().trim().max(80).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).max(1_000_000).optional(),
        cursor: z.string().trim().max(512).optional(),
      })
      .optional()
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { loadBoard } = await import("./board.server");
    return loadBoard(data ?? {});
  });

export const getIndexerStatusFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { getIndexerStatus } = await import("./indexer.server");
    return getIndexerStatus();
  },
);

/**
 * Bounded queue-status check from the board UI (#9).
 * Public page clicks NEVER run unrestricted global `processQueue()` sweeps;
 * scheduled cron workers drain the queue within observed GitHub budgets.
 */
export const refreshBoardIndex = createServerFn({ method: "POST" }).handler(
  async () => {
    const { getIndexerStatus } = await import("./indexer.server");
    const status = await getIndexerStatus();
    return {
      processed: { indexed: 0 },
      status,
      note: "Discovery and refresh jobs run on the scheduled background worker to protect GitHub rate budgets.",
    };
  },
);

export const addBoard = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ username: z.string().trim().min(1).max(80) }).parse(data),
  )
  .handler(async ({ data }) => {
    const { addBoardProfile } = await import("./board.server");
    let headers: Headers | Record<string, string | undefined> | undefined;
    try {
      headers = getRequestHeaders() as unknown as Record<string, string | undefined>;
    } catch {
      headers = undefined;
    }
    return addBoardProfile(data.username, headers);
  });

export const discoverTrending = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        language: z.string().trim().max(40).optional(),
        since: z.enum(["daily", "weekly", "monthly"]).optional(),
        syncToBoard: z.boolean().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { discoverTrendingDevelopers } = await import("./board.server");
    return discoverTrendingDevelopers(data);
  });

export const discoverTrendingRepos = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        language: z.string().trim().max(40).optional(),
        since: z.enum(["daily", "weekly", "monthly"]).optional(),
        syncToBoard: z.boolean().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { discoverTrendingRepositories } = await import("./board.server");
    return discoverTrendingRepositories(data);
  });

export const getBuilderPortfolio = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ username: usernameSchema }).parse(data),
  )
  .handler(async ({ data }) => {
    const { fetchBuilderPortfolio } = await import("./treg.server");
    return fetchBuilderPortfolio(data.username);
  });

export const getLanguageMix = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ username: usernameSchema }).parse(data),
  )
  .handler(
    async ({
      data,
    }): Promise<{ items: LanguageMixItem[] } | GithubFnError> => {
      const { fetchLanguageMix } = await import("./fetch.server");
      return fetchLanguageMix(data.username);
    },
  );

export const getActivitySplit = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: usernameSchema,
        from: isoDateSchema,
        to: isoDateSchema,
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<ActivitySplit | GithubFnError> => {
    const { fetchActivitySplit } = await import("./fetch.server");
    return fetchActivitySplit(data);
  });

export const getProfileHistoryFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ username: usernameSchema }).parse(data),
  )
  .handler(async ({ data }) => {
    const { getSql } = await import("@/lib/db");
    const { loadProfileHistory } = await import("./snapshots.server");
    const sql = await getSql();
    return loadProfileHistory(sql, data.username, 60);
  });

export const getSuggestedPeersFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: usernameSchema,
        limit: z.number().int().min(1).max(12).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { suggestNearbyPeers } = await import("./board.server");
    return suggestNearbyPeers(data.username, data.limit ?? 6);
  });

export const getContributionPortfolioFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: usernameSchema,
        today: isoDateSchema,
        windowDays: z.number().int().min(7).max(90).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { fetchContributionPortfolio } = await import("./portfolio.server");
    return fetchContributionPortfolio(data);
  });
