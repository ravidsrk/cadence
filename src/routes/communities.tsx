import { createFileRoute, Link } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { Users } from "lucide-react";
import { AppHeader } from "@/components/dashboard/site-nav";
import { SITE_ORIGIN } from "@/lib/site";
import { profileRoute } from "@/lib/github/username";

const loadCommunitiesFn = createServerFn({ method: "GET" }).handler(
  async () => {
    const { loadCommunityBoards } = await import(
      "@/lib/github/communities.server"
    );
    return loadCommunityBoards();
  },
);

export const Route = createFileRoute("/communities")({
  loader: () => loadCommunitiesFn(),
  head: () => ({
    meta: [
      { title: "Community Boards (Pilot) · Cadence" },
      {
        name: "description",
        content:
          "Opt-in pilot community boards with documented membership and collective public shipping context.",
      },
    ],
    links: [{ rel: "canonical", href: `${SITE_ORIGIN}/communities` }],
  }),
  component: CommunitiesPage,
});

function CommunitiesPage() {
  const { metricVersion, boards } = Route.useLoaderData();
  return (
    <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-5 px-3.5 py-4 sm:gap-6 sm:px-6 sm:py-8">
      <AppHeader subtitle="Community boards (pilot)" />

      <section className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <Users className="size-5 text-accent" />
          <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">
            Community boards
          </h1>
          <span className="rounded-md bg-secondary px-2 py-0.5 font-mono text-xs text-accent">
            Pilot · metric {metricVersion}
          </span>
        </div>
        <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
          Collective public shipping and review context for open-source
          communities with documented membership. These boards highlight shared
          public maintenance—never employee performance rankings—and honor
          profile suppression immediately.
        </p>
      </section>

      <div className="space-y-5">
        {boards.map((board) => (
          <section
            key={board.slug}
            className="rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6"
          >
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="space-y-1">
                <h2 className="font-display text-lg font-semibold text-foreground">
                  {board.name}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {board.description}
                </p>
                <p className="text-xs text-muted-foreground">
                  Membership policy: {board.membershipPolicy}
                </p>
              </div>
              <div className="flex shrink-0 gap-4 font-mono text-xs tabular-nums">
                <div>
                  <p className="text-muted-foreground">Members</p>
                  <p className="mt-0.5 text-base font-semibold text-foreground">
                    {board.indexedMemberCount}/{board.memberCount}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">30D collective</p>
                  <p className="mt-0.5 text-base font-semibold text-accent">
                    {board.collectiveContributions30d.toLocaleString("en-IN")}
                  </p>
                </div>
                <div>
                  <p className="text-muted-foreground">12M reviews</p>
                  <p className="mt-0.5 text-base font-semibold text-foreground">
                    {board.collectiveReviews12m !== null
                      ? board.collectiveReviews12m.toLocaleString("en-IN")
                      : "—"}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-4 grid gap-2.5 border-t border-border/60 pt-4 sm:grid-cols-2 lg:grid-cols-3">
              {board.members.map((m) => (
                <Link
                  key={m.username}
                  to={profileRoute(m.username)}
                  params={{ username: m.username }}
                  className="flex items-center justify-between gap-2.5 rounded-xl bg-secondary/45 p-3 transition-colors hover:bg-secondary"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <img
                      src={m.avatarUrl}
                      alt=""
                      className="size-8 shrink-0 rounded-full outline outline-1 -outline-offset-1 outline-foreground/10"
                    />
                    <div className="min-w-0">
                      <p className="truncate font-mono text-xs font-semibold text-foreground">
                        @{m.username}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        {m.role} · {m.evidenceSource}
                      </p>
                    </div>
                  </div>
                  <div className="text-right font-mono text-xs tabular-nums">
                    {m.indexed && m.score12m !== null ? (
                      <>
                        <p className="font-semibold text-accent">
                          {m.score12m} pts
                        </p>
                        <p className="text-[10px] text-muted-foreground">
                          {(m.total30d ?? 0).toLocaleString("en-IN")} / 30d
                        </p>
                      </>
                    ) : (
                      <span className="text-muted-foreground">Unindexed</span>
                    )}
                  </div>
                </Link>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
