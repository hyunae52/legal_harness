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

C1 (required candidates), C2 (statute/annex parsing), and C4 (bounded retries without treating unproved emptiness as success) are the next urgent fixes. Remaining AGY findings retain their own verification status; this log does not declare them resolved.
