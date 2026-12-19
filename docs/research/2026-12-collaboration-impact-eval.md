# M4 Research Evaluation: Collaboration & Downstream-Impact Signals (#28)

- **Evaluated at:** 2026-12-19T12:11:29.469Z
- **Prototype module:** `src/lib/github/research/collaboration-signals.ts` (strictly isolated from production ranking)
- **Reproduce:** `node --experimental-strip-types scripts/eval-collaboration-prototype.mjs`

## 1. Held-Out Ablation Results

| Archetype | Simple Baseline Count | Experimental Score (0–100) | Uncertainty | Bias / Safeguard Warnings |
| --- | ---: | ---: | --- | --- |
| Reviewer-heavy OSS maintainer | 232 | **100** | low | None |
| Low-follower single-repo specialist | 76 | **100** | low | None |
| Cross-ecosystem contributor | 130 | **100** | low | None |
| Fake-star spiked self-repo owner | 4 | **35** | medium | Repository star spike anomaly detected; stars excluded from experimental collaboration score. |
| Bot-ping-pong inflation attempt | 400 | **93** | medium | High automation interaction share (92%) discounted. |
| Solo hobbyist (no external collabs) | 1 | **12** | high | Single-collaborator or self-interaction scope; cross-team collaboration cannot be inferred. |
| Short-window newcomer (14d) | 12 | **71** | high | None |
| Private enterprise engineer (sparse public) | 2 | **20** | high | Single-collaborator or self-interaction scope; cross-team collaboration cannot be inferred. |

## 2. Sensitivity & Robustness Checks

- **Fake-star immunity:** Increasing `eval-specialist`'s `selfRepoStars` from `15` to `50,000` (with 75% single-day spike ratio) produced **0 points of score change** (100 → 100) and triggered an explicit anomaly warning.
- **Bot-loop discounting:** `eval-bot-loop` (400 raw baseline interactions, 92% with automation accounts) scored **93** vs `eval-reviewer-maintainer` (**100**) and `eval-specialist` (**100**).
- **Private-work & newcomer honesty:** Both `eval-newcomer-14d` and `eval-private-dev` are flagged `uncertainty: high` with explicit missing-context disclosures (private reviews, offline mentorship, code quality).

## 3. Cost & Licensing Assessment

- **OpenDigger / OpenRank license & cost note:** Reusing OpenDigger (Apache-2.0) or computing full ecosystem PageRank over GH Archive requires external ClickHouse/BigQuery graph aggregation and carries heavy popularity bias toward mega-repositories.
- **Observable first-party alternative:** Cadence's existing `#18` Contribution Portfolio already surfaces raw, source-linked PRs opened, PRs merged, PR reviews submitted, issues, and releases on demand without maintaining a global graph pipeline.

## 4. Go / No-Go Recommendation

> **Decision: NO-GO for production leaderboard ranking replacement.**
>
> Keep `collaboration-signals.ts` isolated as a research prototype. While the damped log formula successfully resists fake-star inflation and bot ping-pong on synthetic ablations, compressing collaboration into a second composite score introduces opaque sampling bias against private-repo engineers and small ecosystems. Ship **raw, source-linked collaboration counts in the `#18` Contribution Portfolio** instead, and revisit graph-based signals only if M3/M4 maintainer interviews (`#25`) explicitly demonstrate demand beyond raw review/merge counts.
