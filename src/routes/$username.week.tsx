import { createFileRoute, redirect } from "@tanstack/react-router";
import { WeeklyRecapView } from "@/components/dashboard/weekly-recap-view";
import { AppHeader } from "@/components/dashboard/site-nav";
import { todayIso } from "@/lib/github/load";
import { isGithubFnError } from "@/lib/github/types";
import { buildWeeklyRecap } from "@/lib/github/weekly-recap";
import { isReservedRoute, normalizeUsername } from "@/lib/github/username";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const loadWeeklyFn = createServerFn({ method: "POST" })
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
    const [{ fetchCalendar }, { fetchContributionPortfolio }] = await Promise.all([
      import("@/lib/github/fetch.server"),
      import("@/lib/github/portfolio.server"),
    ]);
    const [calendar, portfolio] = await Promise.all([
      fetchCalendar({ username: data.username, today: data.today }),
      fetchContributionPortfolio({
        username: data.username,
        today: data.today,
        windowDays: 30,
      }).catch(() => null),
    ]);
    if (isGithubFnError(calendar)) {
      return { ok: false as const, error: calendar.error, today: data.today };
    }
    return {
      ok: true as const,
      recap: buildWeeklyRecap({
        calendar,
        today: data.today,
        weekKey: data.weekKey,
        portfolio,
      }),
      today: data.today,
    };
  });

export const Route = createFileRoute("/$username/week")({
  validateSearch: (search: Record<string, unknown>): { w?: string } => {
    const w =
      typeof search.w === "string" && /^\d{4}-W\d{2}$/.test(search.w)
        ? search.w
        : undefined;
    return w ? { w } : {};
  },
  beforeLoad: ({ params, search }) => {
    if (isReservedRoute(params.username)) {
      throw redirect({
        to: "/u/$username/week",
        params: { username: params.username },
        search,
        replace: true,
      });
    }
  },
  loaderDeps: ({ search }) => ({ w: search.w }),
  loader: async ({ params, deps }) => {
    const username = normalizeUsername(params.username);
    const today = todayIso();
    if (!username) {
      return { ok: false as const, error: "Invalid GitHub username.", today };
    }
    return loadWeeklyFn({ data: { username, weekKey: deps.w, today } });
  },
  component: ShortWeeklyRecapPage,
});

function ShortWeeklyRecapPage() {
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
