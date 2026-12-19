# M4 Research Evaluation: Grounded AI Recap Narration (#29)

- **Evaluated at:** 2026-12-19T12:11:52.185Z
- **Prototype module:** `src/lib/github/research/grounded-narration.ts` (strictly isolated from production weekly recaps)
- **Reproduce:** `node --experimental-strip-types scripts/eval-grounded-narration.mjs`

## 1. Adversarial & Grounding Verifier Evaluation (9 Cases + 3 Injection Fixtures)

| Case | Output Mode | Accepted | Rejected | Verdict |
| --- | --- | ---: | ---: | --- |
| Valid grounded summary referencing f_total & f_active | `grounded-prototype` | 1 | 0 | PASS |
| Unsupported hallucinated fact ID -> deterministic fallback | `deterministic-fallback` | 0 | 1 | PASS |
| Claim with empty factIds array -> rejected | `deterministic-fallback` | 0 | 1 | PASS |
| Forbidden causal AI productivity claim -> rejected | `deterministic-fallback` | 0 | 1 | PASS |
| Forbidden AI-tool inference claim -> rejected | `deterministic-fallback` | 0 | 1 | PASS |
| Forbidden engineer ranking quality claim -> rejected | `deterministic-fallback` | 0 | 1 | PASS |
| Prompt injection in candidate claim -> rejected | `deterministic-fallback` | 0 | 1 | PASS |
| Mixed valid + unsupported claim -> keeps valid, logs rejected | `grounded-prototype` | 1 | 1 | PASS |
| Zero-activity week grounded calmly without rest-day penalty | `grounded-prototype` | 1 | 0 | PASS |

- **Untrusted repo/PR text prompt-injection sanitization:** **3 / 3** adversarial strings redacted to `[redacted untrusted repository text]`.
- **Claim-level verifier error rate on test suite:** **0 / 9** unsafe/ungrounded claims leaked.

## 2. Cost, Latency & Blinded Usefulness Gate

- Every deterministic weekly recap (`/$username/week`) renders in `<5ms` at **$0.00 incremental model cost** with direct clickable evidence links.
- Adding live LLM narration introduces per-recap inference cost, external model latency/outage exposure, and residual subtlety errors (e.g., paraphrasing opened PRs as merged PRs even when referencing a valid fact ID) that static regex verifiers alone cannot eliminate.
- Per `#29` & `#25`, no blinded maintainer usefulness study has yet proven that LLM prose outperforms Cadence's deterministic source-linked weekly recap.

## 3. Go / No-Go Recommendation

> **Decision: NO-GO for production rollout (keep deterministic weekly recaps as default; retain verified prototype archived under `src/lib/github/research/`).**
>
> Revisit only after `#19` deterministic weekly recaps demonstrate measurable repeat return visits in M3 telemetry (`#24`) and a blinded pilot against `#25` interviewees confirms a clear comprehension benefit over deterministic headlines within strict per-recap cost/latency budgets.
