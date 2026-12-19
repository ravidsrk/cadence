import { createFileRoute } from "@tanstack/react-router";
import { BoardView } from "@/components/dashboard/board-view";
import {
  parseBoardArchetype,
  parseBoardCohort,
  parseBoardSort,
  parseBoardWindow,
  type BoardSearch,
} from "@/lib/github/board";
import { loadBoardPage } from "@/lib/github/load";
import { SITE_ORIGIN } from "@/lib/site";
import { isValidIsoDate } from "@/lib/github/username";

export const Route = createFileRoute("/board")({
  validateSearch: (search: Record<string, unknown>): BoardSearch => {
    const s = parseBoardSort(search.s);
    const w = parseBoardWindow(search.w);
    const c = parseBoardCohort(search.c);
    const a = parseBoardArchetype(search.a);
    const q =
      typeof search.q === "string" && search.q.trim()
        ? search.q.trim().slice(0, 80)
        : undefined;
    const d =
      typeof search.d === "string" && isValidIsoDate(search.d)
        ? search.d
        : undefined;
    const out: BoardSearch = {};
    if (w !== "12m") out.w = w;
    if (c) out.c = c;
    if (a) out.a = a;
    if (q) out.q = q;
    if (d) {
      out.d = d;
      return out;
    }
    if (s !== "score" && s !== "day") out.s = s;
    return out;
  },
  loaderDeps: ({ search }) => ({
    s: search.s,
    w: search.w,
    d: search.d,
    c: search.c,
    a: search.a,
    q: search.q,
  }),
  loader: async ({ deps }) =>
    loadBoardPage({
      sort: deps.s,
      window: deps.w,
      date: deps.d,
      cohort: deps.c,
      archetype: deps.a,
      q: deps.q,
    }),
  head: () => ({
    meta: [
      { title: "Leaderboard · Cadence" },
      {
        name: "description",
        content:
          "Authoritative server-ranked GitHub shipping index across 7d, 30d, 90d, and 12m horizons and evidence-based language cohorts.",
      },
    ],
    links: [{ rel: "canonical", href: `${SITE_ORIGIN}/board` }],
  }),
  component: BoardPage,
});

function BoardPage() {
  const data = Route.useLoaderData();
  const search = Route.useSearch();
  const date =
    search.d && search.d <= data.today ? search.d : undefined;
  return (
    <BoardView
      entries={data.entries}
      asOf={data.asOf}
      metricVersion={data.metricVersion}
      cohortVersion={data.cohortVersion}
      populationTotal={data.populationTotal}
      total={data.total}
      hasMore={data.hasMore}
      nextCursor={data.nextCursor}
      cohortCounts={data.cohortCounts}
      indexer={data.indexer}
      sort={search.s}
      window={search.w}
      cohort={search.c}
      archetype={search.a}
      searchQuery={search.q}
      date={date}
      today={data.today}
    />
  );
}
