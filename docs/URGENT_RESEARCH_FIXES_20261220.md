# Urgent review follow-up — 2026-12-20

Baseline: `c07a4bd21868245d7bf52f946c25478f0a1a3974`.
Sources: the 2026-12-20 timeout review and AGY's `Regal Harness Develop Meeting` (Astra C1/C2/C4).

## Timeout delivery

- Retain the provider's 60-second startup/request limits; allow 75 seconds for HTTP response delivery and 90 seconds in the desktop bridge, including catalog discovery and doctor.
- A cold catalog failure now returns the local tax discovery fallback, or the original error, without starting a second provider connection attempt.
- Doctor consumes the health response, clears its health deadline, and checks the stateless HTTP MCP endpoint. This avoids retaining a one-shot SSE connection or forcibly exiting during native socket cleanup on Windows; the normal desktop bridge continues to use SSE.
- Added regression coverage: actual 21-second cold startup through the bridge and doctor, HTTP fallback after a scaled provider deadline and cleanup, and no repeated cold startup.
- Before the fix all three product regressions failed. After the fix the five timeout/startup tests pass; context-diet and transport lifetime checks also pass. Full release checks follow the urgent research-engine patches.
- Read-only GCE check: the running service has no overrides for the affected timeout variables. Deployment will use the new defaults.

## Research integrity scope

C1 (required candidates), C2 (statute/annex parsing), and C4 (bounded retries without treating unproved emptiness as success) are the urgent fixes. Remaining AGY findings retain their own verification status; this log does not declare them resolved.

### C1: required candidate adoption

- Required-search registration now uses the same normalized search signature as obligation completion, including omitted defaults.
- Candidates from a previously exploratory search are promoted when that search is adopted by a current required obligation. Coverage calculation does not mutate the historical candidate ledger.
- Before the fix both omitted-display and pre-anchor searches incorrectly returned structurally_complete without reading the discovered precedent. Both now return blocked/CANDIDATE_BODY_REQUIRED, just like the explicit-default control.
- All 60 integrity, authority coverage and follow-up regressions passed after this change.

### C2: statute and addendum provenance

- Paginated and full tables of contents remain discovery-only and never create statute anchors.
- Addenda preserve each amendment header, inline article text and exact source offsets. Annex article numbers do not become main-statute anchors.
- Provider navigation and injected strategy warnings are excluded from citable statute passages without dropping subsequent articles.
- Five regressions using the actual pinned korean-law-mcp renderer failed before the fix. All 81 selected integrity, research, requirements and authority tests passed afterward.

### C4: finite required-research retries

- Required-search registration retains its normalized scope even when a provider throws without a result. Automatic retries are counted across job IDs within the same revision.
- Permanent failures and partial responses stop after one attempt; transient provider failures permit one retry. Rate-limit delays are honored while other executable obligations continue.
- Unproved NOT_FOUND remains SEARCH_EMPTY_UNPROVED. One broader query may discover usable candidates, but does not silently complete the original unproved search.
- Failed candidate bodies are not fetched repeatedly; their missing-body/review gaps remain explicit. Source gaps never become a successful review merely because retry work ended.
- Progress and stage guidance expose waiting_for_retry/retry_after_ms. A new revision has its own retry window and retains previous failures.
- Eight focused regressions pass, including provider text errors, broader positive results, stalled bodies, rate limits, and revision changes. The initial five failing cases reproduced starvation, repeated body fetches, and ignored rate-limit delays.

## Validation and remaining work

- Full build and regression gate: 493/493 tests passed on Windows / Node 24.13.1. The subsequent doctor lifecycle correction is checked separately by the timeout/startup regressions and clean-package test.
- Runtime dependency audit: zero findings. Tracked Git history secret scan: zero findings.
- Real pinned NTS parser/MCP/REST/research integration: 2/2 offline contracts passed. The initial local failure was a missing upstream `respx` test dependency; an isolated provider environment was installed with the repository's `--dev` installer.
- Final doctor correction: 5/5 timeout/startup regressions and all 10 clean-package checks passed, including public and legacy-authenticated doctor commands. The package artifact digest is `e7a6a69b46df1a2e1840bbbb48aa64aac7e2bb53c1e880497caf2d2fe6acdee4`.
- This batch does not close the remaining AGY Important findings. Next priorities are I3/I4 (per-issue evidence eligibility and plan-update state version), I8/I9 (OLTA document mapping and document-specific follow-up), and I15 (background-research draining during deployment).
- OLTA search proof is still unavailable; unproved empty results remain explicit gaps. C4 bounds automatic required-runner retries within a revision; intentional direct retrieval calls retain the existing resource/lifetime limits.
