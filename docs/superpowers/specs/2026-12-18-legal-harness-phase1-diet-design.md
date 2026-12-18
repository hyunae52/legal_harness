# Legal Harness Phase 1 Design Spec: Context Diet, Modular Stage Guides & Baseline Verification

- **Date:** 2026-12-18
- **Status:** Draft for User Review
- **Branch / Worktree:** `feat/phase1-context-diet` (`C:\repos\simdorei\legal-harness-phase1-diet`)
- **Base Commit:** `2a26265` (`origin/main` — `korean-law-mcp 4.15.55`, `korean-taxlaw-mcp 2.1.0.post2`, `kordoc 4.25.98`, `Zod 4.6.7`)

---

## 1. Purpose, Constraints & Scope

### 1.1 Intended Outcome
Reduce the fixed MCP handshake context footprint of `legal_harness` (`https://law.taxlab.kr/mcp`) by **~70%** without degrading legal/tax research accuracy, and prove the Before/After result with real paired model trials before building Phase 2 tax accuracy features.

### 1.2 Measured Baseline (AS-IS on `origin/main`)
Direct measurement of the live `taxlab-legal` MCP catalog (40 tools + `instructions.md`):

| Layer | Tools | Chars | Est. Tokens (o200k–Claude) | Share |
| --- | ---: | ---: | ---: | ---: |
| Global `instructions` | — | 5,966 | 3,200 – 4,900 | ~8% |
| `korean-law-mcp` (Statute/Court) | 10 | 14,220 | 6,000 – 8,700 | ~15% |
| `korean-taxlaw-mcp` + `kordoc` | 13 | 15,737 | 5,900 – 8,300 | ~15% |
| Research/Reasoning Harness (v1 + v2) | 10 | 66,847 | 23,200 – 31,500 | ~57% |
| Correction PR / Draft Validate / Source Check | 7 | 5,401 | 1,900 – 2,600 | ~5% |
| **Total** | **40** | **108,171** | **40,200 – 56,100** | **100%** |

Root causes confirmed in source (`src/app.ts`, `src/researchContracts.ts`, `src/reasoningContracts.ts`):
1. **Instruction duplication bomb:** `publicSessionInstructions` repeated 14×, `requirementInstructions` 4×, `reasoningInstructions` 4×, `interviewInstructions` 3×, `scopePromotionInstructions` 3×, `correctionInstructions` 2×, plus a PR prompt appended 21× to every upstream tool description.
2. **Monolithic 33.3KB `review_legal_reasoning` schema:** `Citation` inlined 13× and `CheckTarget` 3× by `z.toJSONSchema`, plus Zod v4 verbose UUID regexes/length bounds, plus ~15KB of v2 fields always exposed.
3. **Flat 40-tool exposure over stateless `/mcp`:** All law, taxlaw, local-tax, harness, and unused PR tools load simultaneously at handshake.
4. **Premature stage/domain rules in global `instructions`:** 90%+ of `instructions` (including hardcoded `temporary_two_homes` field lists and pagination/v2 syntax) loads even for simple statute lookups.

### 1.3 Constraints
- **Single `/mcp` endpoint preserved** (plus legacy `/sse` and MCPB/bridge compatibility). No split MCP URLs.
- **Stateless MCP client compatibility:** Must work identically on Claude Desktop/Web, ChatGPT, Codex, Gemini CLI, and Antigravity without relying on dynamic `notifications/tools/list_changed`.
- **Zero upstream parser forking:** Keep `korean-law-mcp`, `korean-taxlaw-mcp`, and `kordoc` running as separate pinned child processes.
- **Existing research engine preserved:** Keep deterministic state/coverage/interview/review logic in `src/research.ts`, `src/researchInterview.ts`, `src/researchReview.ts`, `src/researchCoverage.ts`, `src/reasoningReviewState.ts` intact (minimum diff, no gratuitous rewrites).

### 1.4 Explicitly Out of Scope (Non-Goals)
- **Phase 2 Tax Accuracy Core:** Superseded-ruling validity graphs, automatic addendum/effective-date mapping, new upstream sources (e.g., Official Gazette). Deferred until Phase 1 A/B results expose real remaining error modes.
- **Phase 3 B-Pipeline:** Automated failure→patch→independent-AI-review→PR loop (`supabase` durable failures / `supremeJudge`). Deferred (YAGNI).
- **Consulting Workflow Implementation:** Tax-planning scenario comparison / deterministic calculators. Only a clean architectural extension seam is preserved in Phase 1 (Section 3.5).
- **Legacy Worktree/Branch Housekeeping:** Cleanup of 25+ old local worktrees and `automation/providers-*` remote branches is separate from this PR.

---

## 2. Target Architecture & Token Budget (TO-BE)

### 2.1 High-Level Flow (Hybrid Modular Branching + Response-Driven Progressive Disclosure)

```
MCP Handshake (Always Loaded: ~36,100 chars / ~11.7K–15.5K tokens, ~72% reduction)
├── Global instructions (~500 chars: routing rules + quote-fidelity only)
├── 15 First-Class Lookup + Meta Tools (~17,700 chars)
│   ├── Law (5): search_law, get_law_text, search_decisions, get_decision_text, check_legal_sources
│   ├── National Tax (5): search_tax_interpretations, search_tax_decisions, get_tax_document,
│   │                     lookup_tax_document, read_tax_attachment
│   ├── Local Tax (3): search_local_tax_interpretations, search_local_tax_decisions, lookup_local_tax_document
│   └── Unified Meta (2): discover_tools, execute_tool  ──► routes 9 folded law/taxlaw tools + 80+ upstream law tools
└── 8 Compact Research Stage Tools (~17,900 chars, v1 compact + $defs, 1-line descriptions)
    └── presentResearch() dynamically injects stage-specific `next_step_guide` from `src/stageGuides.ts`
        ├── ask_user branch        ──► 1-question interview guide (+ profile fields only when matched)
        ├── assess_requirements    ──► requirement necessity evaluation guide
        ├── retrieve branch        ──► anchor/followup retrieval guide
        └── review-ready branch    ──► review_legal_reasoning input & citation guide
```

### 2.2 Target Budget Comparison

| Area | AS-IS | TO-BE (Phase 1) | Delta |
| --- | ---: | ---: | ---: |
| Global `instructions` | 5,966 chars | **≤ 600 chars** (~500 target) | **-90%+** |
| First-class Lookup + Local Tax + Meta (+ `check_legal_sources`) | 30,302 chars (24 tools) | **~17,714 chars (15 tools)** | **-42%** (9 folded) |
| Research / Interview / Review | 66,847 chars (10 tools) | **~17,900 chars (8 tools)** | **-73%** (v2 hidden, compact) |
| Correction PR + Draft Validate | 5,056 chars (6 tools) | **0 chars (removed)** | **-100%** |
| **Total MCP Handshake Surface** | **108,171 chars (40 tools · ~40.2–56.1K tok)** | **~36,100 chars (23 tools · ~11.7–15.5K tok)** | **~-67% chars / ~-72% tok** |

*(Automated CI guard enforces `instructions <= 800 chars` and `total handshake surface <= 40,000 chars`.)*

---

## 3. Component Design

### 3.1 Global `instructions` Slimming (`src/stageGuides.ts`, `src/app.ts`)
Replace the concatenated 5,966-char wall-of-text in `src/app.ts` with a single concise constant `globalInstructions` (~500 chars) exported from `src/stageGuides.ts`, containing only always-needed routing and source-fidelity rules:
1. **Branch 1 (Simple Lookup):** For law text, case/ruling text, document numbers, effective dates, or official links, call lookup tools directly—do not start case research.
2. **Source Fidelity:** Preserve exact verbatim quotes including parenthetical exceptions/exclusions; separate summary from quote; distinguish document issue date from publish date.
3. **Provider ID & Attachment Safety:** Do not mix MOLEG serial IDs with NTS `ntstDcmId`; read Board of Audit appeal attachments via `read_tax_attachment`. Use `discover_tools`/`execute_tool` for folded tools (annexes, ordinances, tax forms, guidance).
4. **Branch 2 (Case Application):** Only for legal/tax applicability judgments on a case, start with `start_legal_research` and follow the server response's `next_step_guide` at each stage.

Removed from global `instructions`:
- `publicSessionInstructions` (14× copies deleted; moved to 1-line `session_guide` on initial issuance)
- `interviewInstructions` + `temporary_two_homes` hardcoded field list (moved to `ask_user` stage guide)
- `requirementInstructions` + `scopePromotionInstructions` (moved to `assess_requirements` / pagination stage guides)
- `reasoningInstructions` (removed when v2 is OFF; moved to review stage guide when v2 is enabled)
- `correctionInstructions` (permanently deleted)

### 3.2 Tool Inventory, Deletions & Unified Meta Folding

#### Permanently Deleted (Correction PR — 4 tools + code + tests)
- Delete MCP tools & REST routes: `prepare_correction_pr`, `create_correction_pr`, `get_correction_pr`, `find_legal_corrections`, `/api/corrections/{prepare,create,status}`.
- Delete files: `src/corrections.ts`, `src/correctionGitHub.ts`, `src/correctionMeta.ts`, `tests/correction-pr.test.mjs`, `tests/correction-github.test.mjs`, `tests/correction-init.test.mjs`. Leave historical point-in-time docs in `docs/` untouched (matching existing repo convention) and update `README.md`.
- Remove the 21× appended PR prompt from upstream tools in `src/app.ts`.
- Remove `corrections` wiring from `src/index.ts`, `src/app.ts`, `src/setup.ts`, `src/researchReview.ts` (`correction_suggestion` field).
- Keep `correction_needed` in `review_legal_reasoning` Zod schema as `.optional().default(false)` for backward compatibility with existing callers/pilots, while omitting it from the compact published MCP `inputSchema`.
- Remove `correction_pr` from `/health` and update health tests cleanly (no dead feature status).

#### Unexposed from MCP Only (Legacy Draft Validate — 2 tools)
- Remove `validate_legal_draft` and `validate_tax_draft` from MCP `ListTools` and MCP `CallTool` in `src/app.ts`, and remove their instructions from `gptInstructions` in `src/setup.ts`.
- **Keep `src/gates.ts`, `rules/`, and REST `/api/validate` + `/api/analyze` untouched** so legacy REST routes and existing gate unit tests require zero unnecessary churn.

#### First-Class Lookup + Meta Tools (15 tools)
- **Law (5):** `search_law`, `get_law_text`, `search_decisions`, `get_decision_text`, `check_legal_sources` (345-char historical-version core, directly coupled to `research.ts` and `legalApplicability.ts`).
- **National Tax (5):** `search_tax_interpretations`, `search_tax_decisions`, `get_tax_document`, `lookup_tax_document`, `read_tax_attachment`.
- **Local Tax (3):** `search_local_tax_interpretations`, `search_local_tax_decisions`, `lookup_local_tax_document`.
- **Unified Meta (2):** `discover_tools`, `execute_tool`.

#### Folded Stateless Upstream Tools (9 tools — Zero Functionality Loss)
Folded out of top-level `tools/list` in `LegalRetrievalClient` (`src/taxLawClient.ts`):
- **Law (4):** `legal_analysis`, `legal_research`, `get_annexes`, `ordinance_radar`
- **Taxlaw (5):** `search_tax_guidance`, `get_tax_guidance`, `search_tax_forms`, `search_taxlaw`, `tax_research`

**Unified `discover_tools` / `execute_tool` Wrapper in `LegalRetrievalClient` (`src/taxLawClient.ts`):**
- `listTools()` returns only the 15 first-class tools (filtering out the 9 folded names) and updates the descriptions of `discover_tools` and `execute_tool` to explicitly state they cover **both** specialized MOLEG tools (80+) and folded law/taxlaw tools (별표 `get_annexes`, 조례 `ordinance_radar`, 세법 서식 `search_tax_forms`, 집행기준 `search_tax_guidance`/`get_tax_guidance`, 통합검색 `search_taxlaw`/`tax_research`).
- `callTool('discover_tools', { intent })`:
  1. Matches `intent` against a lightweight keyword/name/description index of the 9 folded tools (returning name, 1-line description, and exact `inputSchema` for matched tools).
  2. Delegates to `korean-law-mcp`'s `discover_tools` as before (if `korean-law-mcp` fails, still returns local folded matches if found; otherwise surfaces the error cleanly).
  3. Combines folded tool matches + upstream MOLEG matches in the response.
- `callTool('execute_tool', { tool_name, params })`:
  1. Rejects unknown/non-object `params` cleanly with 400 `INVALID_INPUT`.
  2. If `tool_name` is in the 5 folded taxlaw tools → invokes `TaxLawClient.callTool(tool_name, params)` (preserving full `normalizeTaxLawResult` & `_meta` tagging).
  3. If `tool_name` is in the 4 folded law tools → invokes `KoreanLawClient.callTool(tool_name, params)`.
  4. Otherwise → delegates to `korean-law-mcp`'s `execute_tool` as before.
- **Internal research harness compatibility:** `LegalRetrievalClient.callTool(directName, args)` continues accepting all folded tool names directly so `research_legal_sources`, `run_required_legal_research`, and `/api/analyze` work without modification.

### 3.3 Research Tool Compaction & v2 Separation (`src/researchContracts.ts`, `src/schemaCompact.ts`)

#### Exposed Research Tools (8 tools, v1 default)
1. `start_legal_research`
2. `update_legal_research`
3. `get_legal_research`
4. `reuse_legal_evidence` *(kept on the `client_session`-scoped research path at ~420 chars so `execute_tool` remains purely stateless lookup—zero auth/session coupling)*
5. `answer_legal_question`
6. `research_legal_sources`
7. `run_required_legal_research`
8. `review_legal_reasoning`

#### v2 Default Separation (`REASONING_REVIEW_V2_ENABLED`, default `false`)
- `prepare_reasoning_review` and `submit_reasoning_review` remain hidden unless `REASONING_REVIEW_V2_ENABLED=true` (existing behavior in `src/app.ts`).
- **New improvement:** When `REASONING_REVIEW_V2_ENABLED=false` (default), `review_legal_reasoning`'s published MCP `inputSchema` **omits v2-only fields** (`reasoning_contract_version`, `answer_blocks`, `finding_responses`, `legal_tests`, `excluded_tests`, `authority_conflicts`, `strongest_opposition`, `test_expression`, `test_result`, `application`, and `TestExpression0..4` `$defs`). Server-side Zod validation still enforces the exact same v1/v2 contract rules.
- When `REASONING_REVIEW_V2_ENABLED=true`, v2 fields and tools appear using the same `$defs` + compact schema projection (cutting v2 `review_legal_reasoning` from 33.3KB → ~13.4KB).

#### Three Non-Breaking Schema Compaction Steps (`src/schemaCompact.ts`)
1. **1-Line Tool Descriptions:** Replace all multi-paragraph duplicated descriptions on the 8 research tools (19,968 chars → ~500 chars total, ~60 chars each).
2. **`$defs` Deduplication:** Extract repeated `Citation` (13× inline in `review_legal_reasoning`) and `CheckTarget` (3× inline when v2 enabled) into top-level `$defs` and replace occurrences with `{"$ref": "#/$defs/Citation"}` / `{"$ref": "#/$defs/CheckTarget"}`.
3. **Compact Published JSON Schema Projection:** Strip noisy constraint metadata from the MCP `tools/list` `inputSchema` (`pattern`, `minLength`, `maxLength`, `minItems`, `maxItems`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `additionalProperties`, `$id`) while keeping `type`, `properties`, `required`, `enum`, `const`, `items`, `anyOf`, `oneOf`, `format`, `$ref`, `$defs`, and brief field `description`s where needed.
   - **Runtime safety invariant:** Every MCP and REST tool call still parses through the unmodified strict Zod schemas (`researchSchemas[name].safeParse(...)`) and returns structured `inputDiagnostics` errors on invalid input.

### 3.4 Response-Driven Progressive Disclosure (`src/stageGuides.ts` + `src/researchPresentation.ts`)

Create a single focused module `src/stageGuides.ts` (~80–120 lines) exporting:
- `globalInstructions`: ~500-char MCP server instruction string.
- `buildStageGuide(ctx)`: pure function inspecting already-computed response state (`tool`, `next_action`, `profiles`, `retrieval_progress`, `has_more`, `has_session`, `reasoning_v2_enabled`, `review_status`) and returning a concise `next_step_guide` object (`{ stage, rules: string[], input_hint?: string }`) attached inside `presentResearch()`.

Stage routing table:

| Runtime Condition | `stage` | Dynamic Guide Content (2–4 concise lines) |
| --- | --- | --- |
| `interview.next_action === 'ask_user'` | `interview` | Ask only `interview.next_question` naturally; record via `answer_legal_question` with source (`unknown` if unsure, keep month/year precision). **Only if `plan.issues` includes `profile === 'temporary_two_homes'`,** include the 6 temporary-two-homes fact/date role rules. |
| `interview.next_action === 'assess_requirements'` | `requirements` | Evaluate unresolved hypotheses against observed sources via `update_legal_research({ research_id, expected_revision, expected_state_version, requirement_assessments })` without re-sending `plan`. |
| `retrieval_progress.retrieval_allowed && (pending_search_count > 0 \|\| missing_body_candidate_count > 0 \|\| evidence_index.length === 0)` | `retrieve` | Anchor relevant statutes via `research_legal_sources(get_law_text / check_legal_sources)`, then run `run_required_legal_research` with a fresh UUID until required searches/bodies complete. |
| `interview.next_action === 'research_sources_and_review'` (and evidence present, not yet reviewed) | `review` | Submit exact draft, issue claims, verbatim passage `quote`s (`evidence_id` UUID + `passage_id`), counter-evidence, `legal_basis`, and `blocking_conditions` to `review_legal_reasoning`. *(If v2 enabled, also include the 2-line v2 `answer_blocks` + `prepare`/`submit` note.)* |
| Conditional add-ons (1 line each only when triggered) | — | ① `client_session` first minted on `start_legal_research` → pass `client_session` to follow-up calls, never display/ask user. ② `page.has_more === true` → pass `next_cursor` as-is to `get_legal_research`. ③ `scope_review` has deferred `independent_notice` → mention `scope_promotions` 1-liner. |

- **Response size budget compliance:** `next_step_guide` is compact (~250–600 bytes) and included before `presentResearch()`'s existing `30_000`-byte summary truncation loop so the `research-response-v3` 32KiB contract is never violated.

### 3.5 Future Extension Seam: Tax Consulting Branch (Design-Ready, Deferred by YAGNI)
No consulting code is written in Phase 1. However, this design cleanly supports adding a 3rd branch later with minimal diff:
- `globalInstructions` adds **1 line (~35 chars)** routing tax-planning / scenario-comparison requests (e.g., 법인전환, 증여 vs 양도, 배당/감자 구조설계) into a future consulting entry point or `mode: 'consulting'`.
- All consulting checklists, A/B/C comparison templates, anti-avoidance risk checks (부당행위계산부인·실질과세·사후관리), and deterministic tax-calculator guides live strictly inside `src/stageGuides.ts` and load only on consulting branch entry—adding **0 tokens** to simple lookup or standard case-analysis sessions.

---

## 4. Error Handling & Compatibility Boundaries

- **Removed Correction PR endpoints/tools:** Calling old `/api/corrections/*` returns standard 404; calling deleted MCP tools returns standard `MCP_UNKNOWN_TOOL` (400). Anonymous calls to `/api/failures` or `submit_failure` return 403 `AUTH_REQUIRED` instead of pointing to removed correction PR endpoints. Existing `CORRECTION_*` enum entries in `src/usageFailures.ts` remain allowed so historical SQLite usage logs stay readable.
- **Unexposed `validate_*` MCP tools:** Calling via MCP returns `MCP_UNKNOWN_TOOL`; REST `/api/validate` and `/api/analyze` continue working unchanged.
- **`execute_tool` validation & error isolation:** Unknown `tool_name` delegates to `korean-law-mcp` (which returns its standard error); folded taxlaw errors pass through `normalizeTaxLawResult` and existing `errorDiagnostics`; malformed `params` returns 400 `INVALID_INPUT`.
- **Compact schema vs Zod strictness:** Any omitted regex/length violation (e.g., bad UUID, >2000 char reason, extra property) is caught by server Zod `safeParse` and converted into actionable `inputDiagnostics` errors pointing to the exact field and allowed values.
- **`/openapi.json` & `src/setup.ts`:** Automatically reflects the slimmed research schemas and omits deleted correction PR paths and unexposed `validate_*` MCP instructions.

---

## 5. Verification & Before/After A/B Evaluation Plan

### 5.1 Automated Verification (CI Gate)
All existing checks must pass:
- `npm run review` (`tsc`, desktop MCPB bundle build, all remaining `tests/*.test.mjs`)
- `npm run review:package` (isolated npm tarball install + stdio→SSE smoke)
- `npm run audit:runtime` & `npm run security:secrets`

Plus **4 new Phase 1 regression tests** (in `tests/context-diet.test.mjs`):
1. **Context budget guard:** Live `ListTools` + `instructions` check asserting `instructions.length <= 800`, total serialized `tools/list` + `instructions` `<= 40_000` chars (when v2 OFF), 0 occurrences of deleted PR prompt strings, and `prepare_correction_pr` / `validate_legal_draft` / `validate_tax_draft` absent from `tools/list`.
2. **Unified meta discovery & execution:** `discover_tools({ intent: '서식' })` / `discover_tools({ intent: '별표' })` finds folded taxlaw/law tools with schemas, and `execute_tool` dispatches folded taxlaw & law tools while delegating other tools to `korean-law-mcp`.
3. **Dynamic `next_step_guide` routing:** Verifies `ask_user` (with and without `temporary_two_homes`), `assess_requirements`, `retrieve`, `review`, initial `client_session`, and paginated `has_more` responses each inject only their stage's guide and stay within the 30KB summary limit.
4. **Compact schema integrity:** Verifies `review_legal_reasoning` uses `#/$defs/Citation` (no 13× inline copy), omits `pattern`/`maxLength` noise in `tools/list`, omits v2 fields when v2 is OFF, and still rejects invalid UUIDs / unknown keys at runtime via Zod.

### 5.2 Paired Before/After Model Pilot (`codex` CLI)
Run frozen paired trials using the existing 8 scenarios in `docs/evidence/authority-pilot-protocol-20261001.json`:
- **Simple lookup (2 live):** `statute_only`, `raw_lookup_only`
- **Real tax cases (2 live):** `remaining_two_homes`, `ordinary_two_homes`
- **Controlled synthetic edge cases (4):** `amended_rule`, `administrative_only`, `provider_failure`, `subsequent_change`

**Arms:**
- **Baseline (Before):** `origin/main` (`2a26265`), 40 tools, `REASONING_REVIEW_V2_ENABLED=true`, 108,171 chars.
- **Candidate (After):** `feat/phase1-context-diet`, 23 tools, `REASONING_REVIEW_V2_ENABLED=false` (v1 compact + dynamic `next_step_guide`), ~36,100 chars.

**Pass Criteria:**
1. Handshake context footprint reduced by **≥ 65%** (target ~67% chars / ~72% tokens).
2. **Zero regression** on scenario accuracy, omission screening, and non-entry into case research for `statute_only` / `raw_lookup_only`.
3. `INVALID_INPUT` retry rate does not worsen compared to Baseline.
4. If any scenario regresses because of v2 separation or missing stage guidance, record the exact trace and either strengthen the specific `stageGuides.ts` line or evaluate selective v2 opt-in based on evidence.

---

## 6. File Change Map

| Action | File | Summary |
| --- | --- | --- |
| **Create** | `src/stageGuides.ts` | Global ~500-char `instructions` + `buildStageGuide()` dynamic stage/profile guidance |
| **Create** | `src/schemaCompact.ts` | `$defs` extraction (`Citation`, `CheckTarget`) + compact published JSON Schema projection |
| **Create** | `tests/context-diet.test.mjs` | Budget guard, unified `discover_tools`/`execute_tool`, dynamic `next_step_guide`, schema compaction tests |
| **Modify** | `src/taxLawClient.ts` | Fold 9 low-frequency law/taxlaw tools behind unified `discover_tools`/`execute_tool` wrapper |
| **Modify** | `src/researchContracts.ts` | 1-line tool descriptions; v2-aware compact schema export; make `correction_needed` optional |
| **Modify** | `src/researchPresentation.ts` | Attach `next_step_guide` from `src/stageGuides.ts` within 30KB summary budget |
| **Modify** | `src/researchReview.ts` | Remove `correction_suggestion` output block |
| **Modify** | `src/app.ts` | Use `globalInstructions`; remove correction PR routes/tools & 21× PR footer; unexpose `validate_*` from MCP; pass `reasoningV2Enabled` to schema builder |
| **Modify** | `src/index.ts`, `src/setup.ts`, `src/landing.ts` | Remove correction PR startup/OpenAPI/instruction references; update `gptInstructions` |
| **Modify** | Existing tests referencing removed PR/MCP `validate_*` or old tool counts | Update assertions cleanly (keep REST `/api/validate` tests intact) |
| **Delete** | `src/corrections.ts`, `src/correctionGitHub.ts`, `src/correctionMeta.ts` | Permanently remove unused correction PR feature |
| **Delete** | `tests/correction-pr.test.mjs`, `tests/correction-github.test.mjs`, `tests/correction-init.test.mjs` | Remove deleted feature's unit/integration tests |
