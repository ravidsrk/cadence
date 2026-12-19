/**
 * Pilot Community Boards with explicit documented membership and collective
 * collaboration context (#26).
 *
 * Explicitly kept separate from employee productivity rankings; honors
 * suppression and eligibility rules.
 */
import { getSql, type Sql } from "@/lib/db";
import { ensureIndexerSchema } from "./indexer.server";
import { METRIC_VERSION } from "./provenance";

export type CommunityBoardSummary = {
  slug: string;
  name: string;
  description: string;
  membershipPolicy: string;
  isPilot: boolean;
  memberCount: number;
  indexedMemberCount: number;
  collectiveContributions30d: number;
  collectiveReviews12m: number | null;
  members: Array<{
    username: string;
    displayName: string | null;
    avatarUrl: string;
    role: string;
    evidenceSource: string;
    indexed: boolean;
    score12m: number | null;
    total30d: number | null;
    reviews12m: number | null;
    prs12m: number | null;
    observedAt: string | null;
  }>;
};

export async function loadCommunityBoards(
  sqlOverride?: Sql,
): Promise<{ metricVersion: string; boards: CommunityBoardSummary[] }> {
  const sql = sqlOverride ?? (await getSql());
  await ensureIndexerSchema(sql);

  const boards = await sql<{
    slug: string;
    name: string;
    description: string;
    membership_policy: string;
    is_pilot: boolean;
  }>`
    select slug, name, description, membership_policy, is_pilot
    from community_boards
    order by slug asc
  `.catch(() => []);

  const out: CommunityBoardSummary[] = [];
  for (const b of boards) {
    const members = await sql<{
      username: string;
      role: string;
      evidence_source: string;
      login_display: string | null;
      display_name: string | null;
      avatar_url: string | null;
      score_12m: number | null;
      total_30d: number | null;
      reviews_12m: number | null;
      prs_12m: number | null;
      observed_at: string | Date | null;
      has_cal: boolean | null;
    }>`
      select
        m.username,
        m.role,
        m.evidence_source,
        bp.login_display,
        bp.display_name,
        bp.avatar_url,
        bp.score_12m,
        bp.total_30d,
        bp.reviews_12m,
        bp.prs_12m,
        coalesce(bp.observed_at, bp.indexed_at) as observed_at,
        (bp.calendar_json is not null) as has_cal
      from community_board_members m
      left join board_profiles bp on bp.username = lower(m.username)
      where m.board_slug = ${b.slug}
        and coalesce(bp.suppressed, false) = false
        and coalesce(bp.eligibility_state, 'eligible') not in ('known_automation', 'excluded_reviewed', 'suppressed')
      order by coalesce(bp.score_12m, -1) desc, m.username asc
    `.catch(() => []);

    const mapped = members.map((m) => {
      const login = m.login_display || m.username;
      const indexed = Boolean(m.has_cal);
      return {
        username: login,
        displayName: m.display_name,
        avatarUrl: m.avatar_url || `https://github.com/${login}.png?size=80`,
        role: m.role,
        evidenceSource: m.evidence_source,
        indexed,
        score12m: indexed && m.score_12m !== null ? Number(m.score_12m) : null,
        total30d: indexed && m.total_30d !== null ? Number(m.total_30d) : null,
        reviews12m: m.reviews_12m !== null ? Number(m.reviews_12m) : null,
        prs12m: m.prs_12m !== null ? Number(m.prs_12m) : null,
        observedAt:
          m.observed_at instanceof Date
            ? m.observed_at.toISOString()
            : m.observed_at
              ? String(m.observed_at)
              : null,
      };
    });

    const reviewsKnown = mapped.some((m) => m.reviews12m !== null);
    out.push({
      slug: b.slug,
      name: b.name,
      description: b.description,
      membershipPolicy: b.membership_policy,
      isPilot: Boolean(b.is_pilot),
      memberCount: mapped.length,
      indexedMemberCount: mapped.filter((m) => m.indexed).length,
      collectiveContributions30d: mapped.reduce((s, m) => s + (m.total30d ?? 0), 0),
      collectiveReviews12m: reviewsKnown
        ? mapped.reduce((s, m) => s + (m.reviews12m ?? 0), 0)
        : null,
      members: mapped,
    });
  }

  return { metricVersion: METRIC_VERSION, boards: out };
}
