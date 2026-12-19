import { useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import {
  CheckCircle2,
  EyeOff,
  Mail,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { z } from "zod";
import { AppHeader } from "@/components/dashboard/site-nav";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { todayIso } from "@/lib/github/load";
import { isGithubFnError } from "@/lib/github/types";
import { buildWeeklyRecap } from "@/lib/github/weekly-recap";
import { SITE_ORIGIN } from "@/lib/site";

const startChallengeFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ username: z.string().trim().min(1).max(80) }).parse(data),
  )
  .handler(async ({ data }) => {
    const { createOwnershipChallenge } = await import(
      "@/lib/github/ownership.server"
    );
    return createOwnershipChallenge(data.username);
  });

const verifyChallengeFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: z.string().trim().min(1).max(80),
        challengeCode: z.string().trim().min(5).max(80),
        gistUrl: z.string().trim().max(300).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { completeOwnershipChallenge } = await import(
      "@/lib/github/ownership.server"
    );
    return completeOwnershipChallenge(data);
  });

const setSuppressionFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        proofToken: z.string().min(10),
        targetUsername: z.string().trim().min(1).max(80),
        suppressed: z.boolean(),
        reason: z.string().max(240).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { setProfileSuppression } = await import(
      "@/lib/github/ownership.server"
    );
    return setProfileSuppression(data);
  });

const submitCorrectionFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        proofToken: z.string().min(10),
        targetUsername: z.string().trim().min(1).max(80),
        kind: z.enum([
          "automation_appeal",
          "language_cohort",
          "stale_data",
          "other",
        ]),
        details: z.string().trim().min(5).max(1000),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { submitCorrectionRequest } = await import(
      "@/lib/github/ownership.server"
    );
    return submitCorrectionRequest(data);
  });

const ownerRefreshFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        proofToken: z.string().min(10),
        targetUsername: z.string().trim().min(1).max(80),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const [{ requestOwnerRefresh }, { hashClientFromHeaders }] =
      await Promise.all([
        import("@/lib/github/ownership.server"),
        import("@/lib/github/jobs.server"),
      ]);
    let headers: Record<string, string | undefined> | undefined;
    try {
      headers = getRequestHeaders() as unknown as Record<
        string,
        string | undefined
      >;
    } catch {
      headers = undefined;
    }
    return requestOwnerRefresh({
      ...data,
      clientHash: hashClientFromHeaders(headers),
    });
  });

const previewDigestFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: z.string().trim().min(1).max(39),
        includeRank: z.boolean().optional(),
        includePortfolio: z.boolean().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const [{ fetchCalendar }, { renderDigestPreview }] = await Promise.all([
      import("@/lib/github/fetch.server"),
      import("@/lib/github/digest.server"),
    ]);
    const today = todayIso();
    const calendar = await fetchCalendar({ username: data.username, today });
    if (isGithubFnError(calendar)) {
      return { ok: false as const, error: calendar.error };
    }
    const recap = buildWeeklyRecap({ calendar, today });
    const preview = renderDigestPreview(recap, {
      includeRank: data.includeRank,
      includePortfolio: data.includePortfolio,
      siteOrigin: SITE_ORIGIN,
    });
    return { ok: true as const, preview };
  });

const subscribeDigestFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        username: z.string().trim().min(1).max(39),
        email: z.string().trim().email(),
        includeRank: z.boolean().optional(),
        includePortfolio: z.boolean().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const { createDigestSubscription } = await import(
      "@/lib/github/digest.server"
    );
    return createDigestSubscription(data);
  });

const verifyDigestFn = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z.object({ token: z.string().trim().min(8).max(128) }).parse(data),
  )
  .handler(async ({ data }) => {
    const { verifyDigestSubscription } = await import(
      "@/lib/github/digest.server"
    );
    return verifyDigestSubscription(data.token);
  });

export const Route = createFileRoute("/settings")({
  validateSearch: (search: Record<string, unknown>): { username?: string } => {
    const username =
      typeof search.username === "string" && search.username.trim()
        ? search.username.trim()
        : undefined;
    return username ? { username } : {};
  },
  head: () => ({
    meta: [
      { title: "Profile Controls, Ownership & Digests · Cadence" },
      {
        name: "description",
        content:
          "Verify GitHub profile ownership, appeal automation classifications, suppress public indexing, or subscribe to deterministic weekly recaps.",
      },
    ],
    links: [{ rel: "canonical", href: `${SITE_ORIGIN}/settings` }],
  }),
  component: SettingsPage,
});

function SettingsPage() {
  const search = Route.useSearch();
  const [username, setUsername] = useState(search.username ?? "");
  const [challenge, setChallenge] = useState<{
    username: string;
    githubUserId: number;
    challengeCode: string;
    instructions: string;
  } | null>(null);
  const [gistUrl, setGistUrl] = useState("");
  const [verified, setVerified] = useState<{
    username: string;
    githubUserId: number;
    proofToken: string;
    suppressed: boolean;
  } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Correction form state
  const [corrKind, setCorrKind] = useState<
    "automation_appeal" | "language_cohort" | "stale_data" | "other"
  >("automation_appeal");
  const [corrDetails, setCorrDetails] = useState("");

  // Digest form state
  const [digestUser, setDigestUser] = useState(search.username ?? "");
  const [digestEmail, setDigestEmail] = useState("");
  const [includeRank, setIncludeRank] = useState(true);
  const [includePortfolio, setIncludePortfolio] = useState(true);
  const [digestPreview, setDigestPreview] = useState<{
    subject: string;
    textBody: string;
  } | null>(null);
  const [digestSub, setDigestSub] = useState<{
    destinationMasked: string;
    verificationToken: string;
    unsubscribeToken: string;
    verified: boolean;
  } | null>(null);
  const [digestMsg, setDigestMsg] = useState<string | null>(null);

  async function onStartChallenge(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await startChallengeFn({ data: { username } });
      if (!res.ok) {
        setStatusMsg(res.error);
        return;
      }
      setChallenge({
        username: res.username,
        githubUserId: res.githubUserId,
        challengeCode: res.challengeCode,
        instructions: res.instructions,
      });
    } finally {
      setBusy(false);
    }
  }

  async function onVerifyChallenge() {
    if (!challenge) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await verifyChallengeFn({
        data: {
          username: challenge.username,
          challengeCode: challenge.challengeCode,
          gistUrl: gistUrl.trim() || undefined,
        },
      });
      if (!res.ok) {
        setStatusMsg(res.error);
        return;
      }
      setVerified({
        username: res.username,
        githubUserId: res.githubUserId,
        proofToken: res.proofToken,
        suppressed: res.suppressed,
      });
      setStatusMsg(
        `Verified ownership of @${res.username} (immutable GitHub ID ${res.githubUserId}).`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function onToggleSuppression(nextSuppressed: boolean) {
    if (!verified) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await setSuppressionFn({
        data: {
          proofToken: verified.proofToken,
          targetUsername: verified.username,
          suppressed: nextSuppressed,
        },
      });
      if (!res.ok) {
        setStatusMsg(res.error);
        return;
      }
      setVerified({ ...verified, suppressed: res.suppressed });
      setStatusMsg(
        res.suppressed
          ? `@${res.username} is now suppressed across the leaderboard, discovery queue, and public embed caches.`
          : `Suppression lifted for @${res.username}.`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function onSubmitCorrection(e: FormEvent) {
    e.preventDefault();
    if (!verified) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await submitCorrectionFn({
        data: {
          proofToken: verified.proofToken,
          targetUsername: verified.username,
          kind: corrKind,
          details: corrDetails,
        },
      });
      if (!res.ok) {
        setStatusMsg(res.error);
        return;
      }
      setCorrDetails("");
      setStatusMsg(`Submitted auditable correction request #${res.requestId}.`);
    } finally {
      setBusy(false);
    }
  }

  async function onRequestRefresh() {
    if (!verified) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await ownerRefreshFn({
        data: {
          proofToken: verified.proofToken,
          targetUsername: verified.username,
        },
      });
      if (!res.ok) {
        setStatusMsg(res.error);
        return;
      }
      if (res.job.status === "queued") {
        setStatusMsg(
          res.job.coalesced
            ? "A refresh job is already queued for your profile."
            : "Queued bounded profile refresh.",
        );
      } else if (res.job.status === "already_fresh") {
        setStatusMsg(`Profile was already refreshed at ${res.job.observedAt}.`);
      } else {
        setStatusMsg(
          "message" in res.job ? res.job.message : "Refresh request recorded.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  async function onPreviewDigest() {
    if (!digestUser.trim()) return;
    setDigestMsg(null);
    const res = await previewDigestFn({
      data: { username: digestUser, includeRank, includePortfolio },
    });
    if (!res.ok) {
      setDigestMsg(res.error);
      return;
    }
    setDigestPreview(res.preview);
  }

  async function onSubscribeDigest(e: FormEvent) {
    e.preventDefault();
    setDigestMsg(null);
    const res = await subscribeDigestFn({
      data: {
        username: digestUser,
        email: digestEmail,
        includeRank,
        includePortfolio,
      },
    });
    if (!res.ok) {
      setDigestMsg(res.error);
      return;
    }
    setDigestSub({
      destinationMasked: res.destinationMasked,
      verificationToken: res.verificationToken,
      unsubscribeToken: res.unsubscribeToken,
      verified: false,
    });
    setDigestMsg(
      `Subscription created for ${res.destinationMasked}. Confirm verification below—no digest is ever sent before verification.`,
    );
  }

  async function onVerifyDigest() {
    if (!digestSub) return;
    const res = await verifyDigestFn({
      data: { token: digestSub.verificationToken },
    });
    if (res.ok) {
      setDigestSub({ ...digestSub, verified: true });
      setDigestMsg("Destination verified. Weekly digests are now opt-in active.");
    }
  }

  return (
    <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-5 px-3.5 py-4 sm:gap-6 sm:px-6 sm:py-8">
      <AppHeader subtitle="Profile controls & digests" />

      <div className="grid gap-5 lg:grid-cols-2">
        {/* Ownership Verification, Corrections & Suppression (#17) */}
        <section className="space-y-4 rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <ShieldCheck className="size-5 text-accent" />
              <h1 className="font-display text-xl font-bold tracking-tight sm:text-2xl">
                Verify profile ownership
              </h1>
            </div>
            <p className="text-sm text-muted-foreground">
              Verify ownership against your immutable GitHub account ID (no
              private repo OAuth scopes required) to appeal an automation flag,
              request a bounded refresh, or permanently suppress public indexing.
            </p>
          </div>

          <form onSubmit={onStartChallenge} className="flex gap-2">
            <Input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="GitHub username"
              className="font-mono"
            />
            <Button type="submit" disabled={busy || !username.trim()}>
              Start verification
            </Button>
          </form>

          {challenge && !verified ? (
            <div className="space-y-3 rounded-xl bg-secondary/50 p-4 text-sm">
              <p className="text-muted-foreground">{challenge.instructions}</p>
              <div className="rounded-lg bg-card px-3 py-2 font-mono text-xs text-accent select-all">
                {challenge.challengeCode}
              </div>
              <Input
                value={gistUrl}
                onChange={(e) => setGistUrl(e.target.value)}
                placeholder="Optional: https://gist.github.com/you/..."
                className="font-mono text-xs"
              />
              <Button
                type="button"
                disabled={busy}
                onClick={() => void onVerifyChallenge()}
              >
                <CheckCircle2 className="size-4" />
                Verify ownership now
              </Button>
            </div>
          ) : null}

          {verified ? (
            <div className="space-y-4 rounded-xl border border-accent/35 bg-secondary/40 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-mono text-sm font-semibold text-accent">
                    @{verified.username} verified
                  </p>
                  <p className="font-mono text-xs text-muted-foreground">
                    GitHub ID: {verified.githubUserId} · Status:{" "}
                    {verified.suppressed ? "Suppressed" : "Publicly eligible"}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void onRequestRefresh()}
                  >
                    <RefreshCw className="size-3.5" />
                    Request refresh
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={verified.suppressed ? "outline" : "secondary"}
                    disabled={busy}
                    onClick={() => void onToggleSuppression(!verified.suppressed)}
                  >
                    <EyeOff className="size-3.5" />
                    {verified.suppressed
                      ? "Lift suppression"
                      : "Suppress indexing"}
                  </Button>
                </div>
              </div>

              <form
                onSubmit={onSubmitCorrection}
                className="space-y-2.5 border-t border-border/60 pt-3"
              >
                <p className="text-xs font-medium text-foreground">
                  Submit correction or automation appeal
                </p>
                <select
                  value={corrKind}
                  onChange={(e) =>
                    setCorrKind(e.target.value as typeof corrKind)
                  }
                  className="h-9 w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground"
                >
                  <option value="automation_appeal">
                    Appeal automation classification
                  </option>
                  <option value="language_cohort">
                    Language cohort correction
                  </option>
                  <option value="stale_data">Stale observation report</option>
                  <option value="other">Other data correction</option>
                </select>
                <textarea
                  value={corrDetails}
                  onChange={(e) => setCorrDetails(e.target.value)}
                  rows={3}
                  placeholder="Describe the correction or context…"
                  className="w-full rounded-lg border border-border bg-card p-2.5 text-xs text-foreground placeholder:text-muted-foreground"
                />
                <Button type="submit" size="sm" disabled={busy || corrDetails.length < 5}>
                  Submit request
                </Button>
              </form>
            </div>
          ) : null}

          {statusMsg ? (
            <p className="text-xs font-medium text-accent">{statusMsg}</p>
          ) : null}
        </section>

        {/* Opt-in Weekly Digest with Deterministic Preview & Unsubscribe (#21) */}
        <section className="space-y-4 rounded-2xl bg-card p-5 shadow-[var(--shadow-border)] sm:p-6">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <Mail className="size-5 text-accent" />
              <h2 className="font-display text-xl font-bold tracking-tight sm:text-2xl">
                Opt-in weekly digest
              </h2>
            </div>
            <p className="text-sm text-muted-foreground">
              Subscribe to your deterministic source-linked weekly recap. No
              notification is ever sent simply because a profile is indexed, and
              digest preferences never affect leaderboard eligibility.
            </p>
          </div>

          <form onSubmit={onSubscribeDigest} className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <Input
                value={digestUser}
                onChange={(e) => setDigestUser(e.target.value)}
                placeholder="GitHub username"
                className="font-mono"
              />
              <Input
                type="email"
                value={digestEmail}
                onChange={(e) => setDigestEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </div>

            <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeRank}
                  onChange={(e) => setIncludeRank(e.target.checked)}
                />
                Include indexed rank context
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includePortfolio}
                  onChange={(e) => setIncludePortfolio(e.target.checked)}
                />
                Include public PR &amp; review summary
              </label>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void onPreviewDigest()}
                disabled={!digestUser.trim()}
              >
                <Sparkles className="size-3.5" />
                Preview digest
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={!digestUser.trim() || !digestEmail.trim()}
              >
                Subscribe (opt-in)
              </Button>
            </div>
          </form>

          {digestSub ? (
            <div className="space-y-2 rounded-xl bg-secondary/50 p-3.5 text-xs">
              <p className="font-medium text-foreground">
                Destination: {digestSub.destinationMasked} ·{" "}
                {digestSub.verified ? "Verified" : "Pending verification"}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {!digestSub.verified ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void onVerifyDigest()}
                  >
                    Confirm verification
                  </Button>
                ) : null}
                <a
                  href={`/api/digest/unsubscribe?token=${digestSub.unsubscribeToken}`}
                  className="font-mono text-muted-foreground hover:text-accent hover:underline"
                >
                  One-click unsubscribe link
                </a>
              </div>
            </div>
          ) : null}

          {digestMsg ? (
            <p className="text-xs font-medium text-accent">{digestMsg}</p>
          ) : null}

          {digestPreview ? (
            <div className="rounded-xl border border-border/70 bg-secondary/35 p-3.5">
              <p className="font-mono text-xs font-semibold text-foreground">
                Subject: {digestPreview.subject}
              </p>
              <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-muted-foreground">
                {digestPreview.textBody}
              </pre>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
