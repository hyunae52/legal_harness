# Urgent review follow-up — 2026-12-20

Baseline: `c07a4bd21868245d7bf52f946c25478f0a1a3974`.
Sources: the 2026-12-20 timeout review and AGY's `Regal Harness Develop Meeting` (Astra C1/C2/C4).

## Timeout delivery

- Retain the provider's 60-second startup/request limits; allow 75 seconds for HTTP response delivery and 90 seconds in the desktop bridge, including catalog discovery and doctor.
- A cold catalog failure now returns the local tax discovery fallback, or the original error, without starting a second provider connection attempt.
- Doctor releases the health response and exits after closing MCP and flushing its result.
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
