import { useEffect, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import {
  Bookmark,
  Download,
  Plus,
  Swords,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getSuggestedPeersFn } from "@/lib/github/api";
import { downloadText } from "@/lib/github/download";
import { profileRoute } from "@/lib/github/username";
import {
  addWatchlistUser,
  clearWatchlist,
  exportWatchlistJson,
  readWatchlist,
  removeWatchlistUser,
  type WatchlistEntry,
} from "@/lib/github/watchlist";

export function WatchlistPanel({ anchorUsername }: { anchorUsername?: string }) {
  const [entries, setEntries] = useState<WatchlistEntry[]>([]);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [peers, setPeers] = useState<
    Array<{
      username: string;
      name: string | null;
      avatarUrl: string;
      score12m: number;
      total12m: number;
      streak: number;
      languages: string[];
      reason: string;
    }>
  >([]);

  useEffect(() => {
    const saved = readWatchlist();
    setEntries(saved);
    const seed = anchorUsername || saved[0]?.username || "ravidsrk";
    void getSuggestedPeersFn({ data: { username: seed, limit: 6 } })
      .then((res) => setPeers(res))
      .catch(() => setPeers([]));
  }, [anchorUsername]);

  function onAdd(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const res = addWatchlistUser(draft);
    if (!res.ok) {
      setError(res.error ?? "Could not add username.");
      return;
    }
    setEntries(res.entries);
    setDraft("");
  }

  return (
    <section className="space-y-4 rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Bookmark className="size-4 text-accent" />
            <h2 className="font-display text-lg font-semibold">
              Private watchlist &amp; peer benchmark
            </h2>
          </div>
          <p className="text-xs text-muted-foreground">
            Saved locally in this browser only—never sent in shared URLs, public
            APIs, or analytics.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <form onSubmit={onAdd} className="flex gap-1.5">
            <Input
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
              }}
              placeholder="Add @handle"
              className="h-8 w-36 font-mono text-xs"
            />
            <Button type="submit" size="sm" className="h-8">
              <Plus className="size-3.5" />
              Watch
            </Button>
          </form>
          {entries.length > 0 ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() =>
                  downloadText(
                    "cadence-private-watchlist.json",
                    "application/json",
                    exportWatchlistJson(),
                  )
                }
              >
                <Download className="size-3.5" />
                Export
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 text-muted-foreground"
                onClick={() => {
                  clearWatchlist();
                  setEntries([]);
                }}
              >
                <Trash2 className="size-3.5" />
                Clear
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {error ? <p className="text-xs text-rose-400">{error}</p> : null}

      {entries.length === 0 ? (
        <p className="rounded-xl bg-secondary/40 p-3.5 text-xs text-muted-foreground">
          No peers saved yet. Add collaborators or pick from suggested nearby
          builders below to keep a private list on this device.
        </p>
      ) : (
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {entries.map((item) => {
            const compareTarget =
              entries.find((e) => e.username !== item.username)?.username ??
              anchorUsername;
            return (
              <div
                key={item.username}
                className="flex items-center justify-between gap-2 rounded-xl bg-secondary/45 p-3"
              >
                <div className="min-w-0">
                  <Link
                    to={profileRoute(item.username)}
                    params={{ username: item.username }}
                    className="truncate font-mono text-xs font-semibold text-foreground hover:text-accent hover:underline"
                  >
                    @{item.username}
                  </Link>
                  {item.lastObserved ? (
                    <p className="font-mono text-[10px] text-muted-foreground tabular-nums">
                      Last observed: {item.lastObserved.total12m.toLocaleString("en-IN")} ·{" "}
                      {item.lastObserved.streak}d streak
                    </p>
                  ) : (
                    <p className="text-[10px] text-muted-foreground">
                      Saved locally
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {compareTarget && compareTarget !== item.username ? (
                    <Link
                      to="/compare/$a/$b"
                      params={{ a: item.username, b: compareTarget }}
                      className="inline-flex items-center gap-1 rounded-md bg-card px-2 py-1 font-mono text-[10px] text-accent hover:underline"
                    >
                      <Swords className="size-2.5" />
                      vs
                    </Link>
                  ) : null}
                  <button
                    type="button"
                    aria-label={`Remove @${item.username} from watchlist`}
                    onClick={() => setEntries(removeWatchlistUser(item.username))}
                    className="rounded p-1 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {peers.length > 0 ? (
        <div className="border-t border-border/60 pt-4">
          <div className="mb-2.5 flex items-center gap-2">
            <Users className="size-3.5 text-accent" />
            <h3 className="text-xs font-semibold text-foreground">
              Suggested nearby peers (evidence-based)
            </h3>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {peers.map((peer) => {
              const watched = entries.some(
                (e) => e.username.toLowerCase() === peer.username.toLowerCase(),
              );
              return (
                <div
                  key={peer.username}
                  className="flex items-center justify-between gap-2 rounded-xl bg-secondary/35 p-2.5"
                >
                  <div className="min-w-0">
                    <Link
                      to={profileRoute(peer.username)}
                      params={{ username: peer.username }}
                      className="truncate font-mono text-xs font-semibold text-foreground hover:text-accent hover:underline"
                    >
                      @{peer.username}
                    </Link>
                    <p className="truncate text-[10px] text-muted-foreground">
                      {peer.reason}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 shrink-0 px-2 text-[11px]"
                    disabled={watched}
                    onClick={() => {
                      const res = addWatchlistUser(peer.username, {
                        lastObserved: {
                          total12m: peer.total12m,
                          score12m: peer.score12m,
                          streak: peer.streak,
                          observedAt: new Date().toISOString(),
                        },
                      });
                      setEntries(res.entries);
                    }}
                  >
                    {watched ? "Saved" : "+ Watch"}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
