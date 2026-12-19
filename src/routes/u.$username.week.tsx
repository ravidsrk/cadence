import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { WeeklyRecapView } from "@/components/dashboard/weekly-recap-view";
import { AppHeader } from "@/components/dashboard/site-nav";
import { todayIso } from "@/lib/github/load";
import { isGithubFnError } from "@/lib/github/types";
import { buildWeeklyRecap } from "@/lib/github/weekly-recap";
import { normalizeUsername } from "@/lib/github/username";

const loadWeeklyRecapFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: z.string().trim().min(1).max(39),
        weekKey: z.string().regex(/^\d{4}-W\d{2}$/).optional(),
        today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const [{ fetchCalendar }, { fetchContributionPortfolio }, { getSql }, { loadProfileHistory }] =
      await Promise.all([
        import("@/lib/github/fetch.server"),
        import("@/lib/github/portfolio.server"),
        import("@/lib/db"),
        import("@/lib/github/snapshots.server"),
      ]);
    const [calendar, portfolio, history] = await Promise.all([
      fetchCalendar({ username: data.username, today: data.today }),
      fetchContributionPortfolio({
        username: data.username,
        today: data.today,
        windowDays: 30,
      }).catch(() => null),
      getSql()
        .then((sql) => loadProfileHistory(sql, data.username, 14))
        .catch(() => ({ daily: [], ranks: [] })),
    ]);

    if (isGithubFnError(calendar)) {
      return { ok: false as const, error: calendar.error, today: data.today };
    }

    const latestRank = history.ranks[history.ranks.length - 1] ?? null;
    const prevRank =
      history.ranks.length >= 2
        ? history.ranks[history.ranks.length - 2]!
        : null;
    const rankContext = latestRank
      ? {
          currentRank: latestRank.rank,
          priorRank: prevRank?.rank ?? null,
          rankDelta: prevRank ? prevRank.rank - latestRank.rank : null,
          snapshotDate: latestRank.snapshotDate,
        }
      : null;

    const recap = buildWeeklyRecap({
      calendar,
      today: data.today,
      weekKey: data.weekKey,
      portfolio,
      rankContext,
    });
    return { ok: true as const, recap, today: data.today };
  });

export const Route = createFileRoute("/u/$username/week")({
  validateSearch: (search: Record<string, unknown>): { w?: string } => {
    const w =
      typeof search.w === "string" && /^\d{4}-W\d{2}$/.test(search.w)
        ? search.w
        : undefined;
    return w ? { w } : {};
  },
  loaderDeps: ({ search }) => ({ w: search.w }),
  loader: async ({ params, deps }) => {
    const username = normalizeUsername(params.username);
    const today = todayIso();
    if (!username) {
      return { ok: false as const, error: "Invalid GitHub username.", today };
    }
    return loadWeeklyRecapFn({
      data: { username, weekKey: deps.w, today },
    });
  },
  component: WeeklyRecapPage,
});

function WeeklyRecapPage() {
  const data = Route.useLoaderData();
  if (!data.ok) {
    return (
      <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-5 px-4 py-6">
        <AppHeader subtitle="Weekly recap" />
        <div className="rounded-2xl bg-card p-6 text-sm text-muted-foreground shadow-[var(--shadow-border)]">
          {data.error}
        </div>
      </div>
    );
  }
  return <WeeklyRecapView recap={data.recap} today={data.today} />;
}
