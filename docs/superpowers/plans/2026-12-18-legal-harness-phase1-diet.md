# Legal Harness Phase 1 Context Diet Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce `legal_harness`'s fixed MCP handshake context from 40 tools / 108,171 chars (~40.2–56.1K tokens) to 23 tools / ~36,100 chars (~11.7–15.5K tokens) via response-driven stage guides, schema compaction, unified meta folding, and deletion of unused Correction PR and MCP `validate_*` tools, then prove zero accuracy regression with paired Before/After model trials.

**Architecture:** Keep the single stateless `/mcp` endpoint (and legacy `/sse`) and all deterministic research engine files intact. Extract duplicated prose rules into `src/stageGuides.ts` and inject stage-specific `next_step_guide` blocks inside `presentResearch()`; compress MCP `tools/list` schemas via `src/schemaCompact.ts` (`$defs` deduplication + constraint stripping + v2 hiding when `REASONING_REVIEW_V2_ENABLED=false`) while preserving strict server-side Zod validation; fold 9 low-frequency upstream tools behind `LegalRetrievalClient`'s unified `discover_tools`/`execute_tool` wrapper; permanently delete Correction PR code/tests and unexpose MCP `validate_*` tools.

**Tech Stack:** Node.js 22+, TypeScript (`tsc`), Express, `@modelcontextprotocol/sdk`, Zod 4.6.7, `node:test`, Python 3 + `codex` CLI (for Task 6 paired pilot only).

**Spec:** `docs/superpowers/specs/2026-12-18-legal-harness-phase1-diet-design.md`

## Global Constraints

- Single `/mcp` endpoint preserved (plus legacy `/sse` and MCPB/bridge compatibility); no split MCP URLs.
- Stateless MCP client compatibility across Claude, ChatGPT, Codex, Gemini CLI, and Antigravity; never depend on dynamic `notifications/tools/list_changed`.
- Zero upstream parser forking: `korean-law-mcp`, `korean-taxlaw-mcp`, and `kordoc` stay pinned child processes.
- Keep deterministic engine files (`src/research.ts`, `src/researchInterview.ts`, `src/researchReview.ts`, `src/researchCoverage.ts`, `src/reasoningReviewState.ts`, `src/gates.ts`) intact with minimal diff; REST `/api/validate` and `/api/analyze` stay functional.
- Global `instructions` must be `<= 600` chars (automated guard ceiling `<= 800` chars); total `instructions` + serialized `tools/list` (when `REASONING_REVIEW_V2_ENABLED=false`) must be `<= 40,000` chars.
- Keep `check_legal_sources` and all 3 local-tax tools (`search_local_tax_interpretations`, `search_local_tax_decisions`, `lookup_local_tax_document`) first-class in `tools/list`.
- Work strictly inside isolated worktree `C:\repos\simdorei\legal-harness-phase1-diet` on branch `feat/phase1-context-diet` (PowerShell 5.1 commands: use `;` instead of `&&`).

## Review Focus

- **`execute_tool` with malformed `params` or unknown `tool_name`:** Non-object `params` (`null`, string, array) must fail fast with 400 `INVALID_INPUT` without spawning a child process; unknown `tool_name` delegates cleanly to `korean-law-mcp` without crashing `LegalRetrievalClient` (pinned in Task 3).
- **`discover_tools` when `korean-law-mcp` fails while local folded tools match:** Matching folded tools (e.g., `intent: '서식'` or `'별표'`) must still return cleanly with schemas even if upstream `discover_tools` throws; upstream error surfaces only when zero local folded tools match (pinned in Task 3).
- **`presentResearch()` near the 30,000-byte summary cap with `next_step_guide` attached:** Adding `next_step_guide` must never trigger a 500 `RESEARCH_SUMMARY_CONTRACT` overflow; the existing preview-trim loop must hold serialized bytes `<= 30,000` while retaining `next_step_guide` (pinned in Task 2).
- **`review_legal_reasoning` compact schema with v2 OFF receiving v2 fields or bad UUIDs/extra keys:** Server-side Zod `safeParse` must still reject v2-only fields (`answer_blocks`, `legal_tests`) and invalid UUIDs/extra keys with 400 `INVALID_INPUT` and non-reflective `inputDiagnostics` (never echoing submitted secrets), while `tools/list` omits v2 fields and regex bloat (pinned in Task 1 & Task 4).
- **Deleted/unexposed MCP tools vs preserved legacy REST routes:** Calling `prepare_correction_pr`, `validate_legal_draft`, or `validate_tax_draft` over MCP must return a clean `MCP_UNKNOWN_TOOL` error (never 500); REST `/api/corrections/*` returns 404; anonymous `/api/failures` returns 403 `AUTH_REQUIRED`; REST `/api/validate` and `/api/analyze` continue returning 200 (pinned in Task 4).

---

## File Structure

- **Create `src/schemaCompact.ts`**: Pure JSON Schema compaction helper (`dedupeSchemaDefs`, `stripSchemaNoise`, `compactPublishedSchema`) used only for published MCP/OpenAPI schemas.
- **Create `src/stageGuides.ts`**: Single source of truth for ~500-char `globalInstructions` and pure `buildStageGuide()` dynamic response guide builder (with clean extension seam for future consulting branch).
- **Create `tests/context-diet.test.mjs`**: Phase 1 regression suite pinning schema compaction, dynamic stage guides, unified meta folding, budget ceilings, and removal contracts.
- **Modify `src/researchContracts.ts`**: 1-line descriptions, `publishedResearchTools(reasoningV2Enabled)` using `src/schemaCompact.ts`, `correction_needed` optional/default `false`, canonical `researchTools` preserved for `inputDiagnostics`, compact `researchActionPaths`.
- **Modify `src/researchPresentation.ts`**: Attach `next_step_guide` via `buildStageGuide()` before the 30KB summary budget loop.
- **Modify `src/taxLawClient.ts`**: Fold 9 low-frequency law/taxlaw tools out of `LegalRetrievalClient.listTools()` and unify `discover_tools`/`execute_tool` routing in `LegalRetrievalClient.dispatch()`.
- **Modify `src/app.ts`, `src/index.ts`, `src/setup.ts`, `src/researchReview.ts`, `src/landing.ts`, `README.md`**: Wire `globalInstructions` + `publishedResearchTools(reasoningV2Enabled)`, delete Correction PR wiring and 21× PR footer, unexpose MCP `validate_*`, update anonymous `/api/failures` to 403 `AUTH_REQUIRED`.
- **Delete `src/corrections.ts`, `src/correctionGitHub.ts`, `src/correctionMeta.ts`, `tests/correction-pr.test.mjs`, `tests/correction-github.test.mjs`, `tests/correction-init.test.mjs`**: Permanent removal of unused Correction PR feature.
- **Modify existing regression tests**: Update assertions referencing deleted PR tools, MCP `validate_*`, or old `LegalRetrievalClient` tool count.

---

### Task 1: Schema Compaction Module (`src/schemaCompact.ts`) & Research Tool Diet (`src/researchContracts.ts`)

**Files:**
- Create: `src/schemaCompact.ts`
- Modify: `src/researchContracts.ts:121-202`
- Test: `tests/context-diet.test.mjs` (created in this task, expanded in Tasks 2–4)

**Interfaces:**
- Consumes: `Citation`, `CheckTarget`, `TestExpressionSchema`, `expressionDefinitions` from `src/reasoningContracts.ts`; `publicSessionSchema` from `src/publicAccess.ts`.
- Produces:
  - `src/schemaCompact.ts`: `export function compactPublishedSchema(schema: Record<string, unknown>, defs?: Record<string, Record<string, unknown>>): Record<string, unknown>`
  - `src/researchContracts.ts`: `export function publishedResearchTools(reasoningV2Enabled: boolean): Tool[]` (and keeps `export const researchTools: Tool[]` canonical for `inputDiagnostics`, updates `researchActionPaths` to compact v1 schemas, makes `correction_needed: z.boolean().optional().default(false)`).

- [ ] **Step 0: Install pinned dependencies in the fresh worktree**

Run in `C:\repos\simdorei\legal-harness-phase1-diet`:
```powershell
npm ci --ignore-scripts --omit=optional
```
Expected: clean install with exit code `0`.

- [ ] **Step 1: Write the failing test in `tests/context-diet.test.mjs`**

Create `tests/context-diet.test.mjs`:

```javascript
import assert from 'node:assert/strict';
import test from 'node:test';
import { publishedResearchTools, researchSchemas, researchTools } from '../dist/researchContracts.js';
import { inputDiagnostics } from '../dist/inputDiagnostics.js';

test('CD-01: published research tools deduplicate Citation into $defs, strip regex noise, and hide v2 fields when OFF', () => {
  const v1Tools = publishedResearchTools(false);
  assert.equal(v1Tools.length, 8);
  assert.equal(v1Tools.some(t => ['prepare_reasoning_review', 'submit_reasoning_review'].includes(t.name)), false);

  for (const tool of v1Tools) {
    assert.ok((tool.description ?? '').length <= 140, `${tool.name} description too long: ${tool.description?.length}`);
  }

  const review = v1Tools.find(t => t.name === 'review_legal_reasoning');
  assert.ok(review);
  const raw = JSON.stringify(review);
  assert.ok(raw.length <= 7_000, `v1 review_legal_reasoning expected <= 7000 chars, got ${raw.length}`);
  assert.equal(raw.includes('bridge_reason'), true, 'Citation definition should exist once in $defs');
  assert.equal(raw.split('bridge_reason').length - 1, 1, 'Citation must not be inlined multiple times');
  assert.ok(review.inputSchema.$defs?.Citation, '$defs.Citation must be present');
  assert.equal(raw.includes('"pattern"'), false, 'published schema must omit verbose regex patterns');
  assert.equal(raw.includes('"maxLength"'), false, 'published schema must omit maxLength noise');
  assert.equal(raw.includes('answer_blocks'), false, 'v2 fields must be omitted when reasoningV2Enabled=false');
  assert.equal(raw.includes('legal_tests'), false, 'v2 legal_tests must be omitted when reasoningV2Enabled=false');
  assert.equal(raw.includes('correction_needed'), false, 'legacy correction_needed should be omitted from published schema');

  const v2Tools = publishedResearchTools(true);
  assert.equal(v2Tools.length, 10);
  const reviewV2 = v2Tools.find(t => t.name === 'review_legal_reasoning');
  assert.ok(reviewV2.inputSchema.properties.answer_blocks, 'v2 fields must appear when enabled');
  assert.ok(JSON.stringify(reviewV2).length <= 16_000, `v2 review_legal_reasoning expected <= 16000 chars, got ${JSON.stringify(reviewV2).length}`);

  const totalV1 = JSON.stringify(v1Tools).length;
  assert.ok(totalV1 <= 20_000, `8 v1 research tools expected <= 20000 chars, got ${totalV1}`);
});

test('CD-02: server-side Zod stays strict for v2 fields, bad UUIDs, and unknown keys despite compact published schema', () => {
  const canonicalReview = researchTools.find(t => t.name === 'review_legal_reasoning').inputSchema;
  const bad = {
    research_id: 'not-a-uuid',
    expected_revision: 1,
    expected_state_version: 1,
    draft_answer: '답변 초안',
    analysis: [{
      issue_id: 'i1', conclusion_mode: 'conditional', withholding_reason: '근거 확인 필요',
      claims: [], counter_evidence: [], unknowns: [], next_queries: [],
      timing: { status: 'unresolved', reason: '확인', date_roles: [] },
      exceptions: { status: 'unresolved', reason: '확인' },
      legal_tests: [],
    }],
    secret_extra_key: 'do-not-echo-secret',
  };
  const parsed = researchSchemas.review_legal_reasoning.safeParse(bad);
  assert.equal(parsed.success, false);
  const diag = inputDiagnostics(parsed.error, canonicalReview);
  assert.equal(diag.code, 'INVALID_INPUT');
  assert.equal(JSON.stringify(diag).includes('secret_extra_key'), false);
  assert.equal(JSON.stringify(diag).includes('do-not-echo-secret'), false);
  assert.ok(diag.issues.some(i => i.path === 'research_id' && i.format === 'uuid'));
  assert.ok(diag.issues.some(i => i.code === 'unrecognized_keys'));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run in `C:\repos\simdorei\legal-harness-phase1-diet`:
```powershell
npm run build; node --test tests/context-diet.test.mjs
```
Expected: FAIL (`SyntaxError: The requested module '../dist/researchContracts.js' does not provide an export named 'publishedResearchTools'`).

- [ ] **Step 3: Create `src/schemaCompact.ts`**

Create `src/schemaCompact.ts`:

```typescript
type JsonObj = Record<string, unknown>;

const STRIP_KEYS = new Set([
  'pattern', 'minLength', 'maxLength', 'maxItems',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'additionalProperties', '$id',
]);

function isObj(value: unknown): value is JsonObj {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (!isObj(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function stripNoise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNoise);
  if (!isObj(value)) return value;
  const out: JsonObj = {};
  for (const [key, child] of Object.entries(value)) {
    if (STRIP_KEYS.has(key)) continue;
    out[key] = stripNoise(child);
  }
  return out;
}

function replaceMatches(value: unknown, signatures: Map<string, string>, used: Set<string>): unknown {
  if (Array.isArray(value)) return value.map(item => replaceMatches(item, signatures, used));
  if (!isObj(value)) return value;
  const hit = signatures.get(stableStringify(value));
  if (hit) {
    used.add(hit);
    return { $ref: '#/$defs/' + hit };
  }
  const out: JsonObj = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = replaceMatches(child, signatures, used);
  }
  return out;
}

/** Compact a Zod-emitted JSON Schema for MCP tools/list without weakening server Zod parsing. */
export function compactPublishedSchema(
  schema: JsonObj,
  defs: Record<string, JsonObj> = {},
): JsonObj {
  const cleaned = stripNoise(schema) as JsonObj;
  const existingDefs = isObj(cleaned.$defs) ? cleaned.$defs : {};
  const body = { ...cleaned };
  delete body.$defs;

  const signatures = new Map<string, string>();
  const cleanedDefs: Record<string, JsonObj> = {};
  for (const [name, rawDef] of Object.entries(defs)) {
    const cleanDef = stripNoise(rawDef) as JsonObj;
    cleanedDefs[name] = cleanDef;
    signatures.set(stableStringify(cleanDef), name);
  }

  const used = new Set<string>();
  const compacted = replaceMatches(body, signatures, used) as JsonObj;
  const finalDefs: Record<string, unknown> = { ...existingDefs };
  for (const name of used) finalDefs[name] = cleanedDefs[name];
  if (Object.keys(finalDefs).length) compacted.$defs = finalDefs;
  return compacted;
}
```

- [ ] **Step 4: Update `src/researchContracts.ts` with compact published tools & optional `correction_needed`**

Modify `src/researchContracts.ts`:
1. Import `CheckTarget` from `./reasoningContracts.js` and `compactPublishedSchema` from `./schemaCompact.js`.
2. On line 123 (`researchSchemas.review_legal_reasoning`), change `correction_needed: z.boolean()` to `correction_needed: z.boolean().optional().default(false)`.
3. Add concise 1-line `publishedDescriptions: Record<ResearchTool, string>` (each ≤ 90 chars) and `publishedResearchTools(reasoningV2Enabled: boolean): Tool[]`:
   - Uses `z.toJSONSchema(Citation, { io: 'input' })` and `z.toJSONSchema(CheckTarget, { io: 'input' })` as `$defs` inputs to `compactPublishedSchema(...)`.
   - When `reasoningV2Enabled` is `false`: filters out `prepare_reasoning_review` and `submit_reasoning_review`, strips v2-only keys (`reasoning_contract_version`, `answer_blocks`, `finding_responses`, `$defs` `TestExpression*`, analysis `legal_tests`/`excluded_tests`/`authority_conflicts`/`strongest_opposition`, claim `test_expression`/`test_result`/`application`) and legacy `correction_needed` from `review_legal_reasoning`'s published `inputSchema` BEFORE calling `compactPublishedSchema`.
   - When `reasoningV2Enabled` is `true`: includes all 10 tools, omits `correction_needed` from published schema, and compacts all schemas with `$defs` (`Citation`, `CheckTarget`, `TestExpression0..4`).
   - Keeps `export const researchTools: Tool[]` exported unchanged for canonical `inputDiagnostics` and existing unit tests (`review-input-recovery.test.mjs`).
   - Updates `researchActionPaths` to read from `publishedResearchTools(false)` so `/openapi.json` stays slim.

Exact helper block to add at the bottom of `src/researchContracts.ts` (replacing lines 192-202 and adding `publishedResearchTools`):

```typescript
const publishedDescriptions: Record<ResearchTool, string> = {
  start_legal_research: '사건 판단 연구를 시작하고 쟁점·필수 사실·기준일을 등록합니다. 응답의 next_step_guide를 따르세요.',
  update_legal_research: '계획 교체, 요건 필요성 평가(requirement_assessments), 또는 독립 안내 승격 중 하나를 반영합니다.',
  get_legal_research: '현재 연구 요약, 페이지별 목록(worklist/requirements/evidence_index 등), 또는 선택 원문(evidence_ids)을 조회합니다.',
  reuse_legal_evidence: '계획 revision 변경 후 보관 중인 기존 원문을 현재 쟁점에 다시 연결합니다.',
  answer_legal_question: 'interview.next_question에 대한 사용자 답변(사실·날짜·미확인) 1건을 기록합니다.',
  research_legal_sources: '공식 법령·판례·예규 도구를 호출해 연구에 귀속된 evidence_id와 원문을 확보합니다.',
  run_required_legal_research: '확보된 법령 조문 앵커로 필수 판례·예규·후속 검색을 최대 4단계 자동 진행합니다.',
  review_legal_reasoning: '최종 초안의 주장·원문 인용·반론·적용 시점·범위 연결 구조를 검사합니다.',
  prepare_reasoning_review: '저장된 v2 분석과 답변으로 재검토 자료 묶음(review_packet)을 생성합니다.',
  submit_reasoning_review: 'review_packet 전체를 검토한 결과(revise/qualified/no_detected_issue)를 제출합니다.',
};

const { $schema: _cs, ...citationJsonSchema } = z.toJSONSchema(Citation, { io: 'input' }) as Record<string, unknown>;
const { $schema: _ts, ...checkTargetJsonSchema } = z.toJSONSchema(CheckTarget, { io: 'input' }) as Record<string, unknown>;

function stripV2ReviewFields(schema: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(schema) as Record<string, any>;
  delete copy.$defs;
  if (copy.properties) {
    for (const key of ['reasoning_contract_version', 'answer_blocks', 'finding_responses', 'correction_needed']) {
      delete copy.properties[key];
    }
    const analysisProps = copy.properties.analysis?.items?.properties;
    if (analysisProps) {
      for (const key of ['legal_tests', 'excluded_tests', 'authority_conflicts', 'strongest_opposition']) {
        delete analysisProps[key];
      }
      const claimProps = analysisProps.claims?.items?.properties;
      if (claimProps) {
        for (const key of ['test_expression', 'test_result', 'application']) delete claimProps[key];
      }
    }
  }
  if (Array.isArray(copy.required)) {
    copy.required = copy.required.filter((k: string) => k !== 'correction_needed');
  }
  return copy;
}

export function publishedResearchTools(reasoningV2Enabled: boolean): Tool[] {
  return researchTools
    .filter(tool => reasoningV2Enabled || !['prepare_reasoning_review', 'submit_reasoning_review'].includes(tool.name))
    .map(tool => {
      let rawSchema = structuredClone(tool.inputSchema) as Record<string, any>;
      if (tool.name === 'review_legal_reasoning') {
        if (!reasoningV2Enabled) rawSchema = stripV2ReviewFields(rawSchema);
        else {
          delete rawSchema.properties?.correction_needed;
          if (Array.isArray(rawSchema.required)) rawSchema.required = rawSchema.required.filter((k: string) => k !== 'correction_needed');
        }
      }
      const defs: Record<string, Record<string, unknown>> = { Citation: citationJsonSchema };
      if (reasoningV2Enabled) defs.CheckTarget = checkTargetJsonSchema;
      const inputSchema = compactPublishedSchema(rawSchema, defs) as Tool['inputSchema'];
      return {
        ...tool,
        description: publishedDescriptions[tool.name as ResearchTool],
        inputSchema,
      };
    });
}

export const researchActionPaths = Object.fromEntries(publishedResearchTools(false).map(tool => ['/api/research/' + researchRoutes[tool.name as ResearchTool], { post: {
  operationId: tool.name, description: tool.description, 'x-openai-isConsequential': false,
  requestBody: { required: true, content: { 'application/json': { schema: tool.inputSchema } } },
  responses: { '200': { description: 'Research state or structural review. Inspect failed attempts and gaps. Never legal approval.', content: { 'application/json': { schema: {
    type: 'object', properties: { client_session: publicSessionSchema, research_id: { type: 'string' }, revision: { type: 'integer' }, state_version: { type: 'integer' },
      status: { type: 'string' }, legal_verification: { type: 'string' }, evidence: { type: 'array', items: { type: 'object', additionalProperties: true } },
      findings: { type: 'array', items: { type: 'object', additionalProperties: true } },
      question_scope_complete: { type: 'boolean' }, declared_scope_review_complete: { type: 'boolean' },
      scope_completion: { type: 'object', additionalProperties: true } }, additionalProperties: true,
  } } } }, default: { description: 'Authentication, invalid input, stale session/revision, capacity or shutdown error.' } },
} }]));
```

- [ ] **Step 5: Run tests to verify Task 1 passes (including `review-input-recovery.test.mjs`)**

Run:
```powershell
npm run build; node --test tests/context-diet.test.mjs tests/review-input-recovery.test.mjs tests/reasoning-v2.test.mjs
```
Expected: All PASS.

- [ ] **Step 6: Commit Task 1**

```powershell
git add src/schemaCompact.ts src/researchContracts.ts tests/context-diet.test.mjs
git commit -m "feat: add compact MCP schema projection and slim research tool definitions"
```

---

### Task 2: Modular Stage Guides (`src/stageGuides.ts`) & Dynamic Injection (`src/researchPresentation.ts`)

**Files:**
- Create: `src/stageGuides.ts`
- Modify: `src/researchPresentation.ts:1-89`
- Test: `tests/context-diet.test.mjs` (append tests) and `tests/research-presentation.test.mjs`

**Interfaces:**
- Consumes: `presentResearch` state shape from `src/researchPresentation.ts` (`interview.next_action`, `plan.issues[].profile`, `plan.scope_review`, `retrieval_progress`, `recovery.available_actions`, `evidence_index`, `reasoning_contract_version`).
- Produces:
  - `src/stageGuides.ts`:
    - `export const globalInstructions: string` (`<= 600` chars)
    - `export interface StageGuide { stage: 'interview' | 'requirements' | 'retrieve' | 'review' | 'page' | 'session'; rules: string[]; profile_note?: string }`
    - `export function buildStageGuide(ctx: StageGuideContext): StageGuide | undefined`
  - `src/researchPresentation.ts`: `presentResearch(name, raw, state, opts?: { firstSession?: boolean; reasoningV2Enabled?: boolean })` attaches `next_step_guide` inside summary/page/review responses before the 30KB trim loop.

- [ ] **Step 1: Add failing dynamic stage-guide & 30KB cap tests to `tests/context-diet.test.mjs`**

Append to `tests/context-diet.test.mjs`:

```javascript
import { buildStageGuide, globalInstructions } from '../dist/stageGuides.js';
import { presentResearch } from '../dist/researchPresentation.js';

test('CD-03: globalInstructions stays <= 600 chars and contains routing without stage/profile/PR bloat', () => {
  assert.ok(globalInstructions.length <= 600, `globalInstructions too long: ${globalInstructions.length}`);
  assert.equal(globalInstructions.includes('temporary_two_homes'), false);
  assert.equal(globalInstructions.includes('prepare_correction_pr'), false);
  assert.equal(globalInstructions.includes('validate_legal_draft'), false);
  assert.equal(globalInstructions.includes('research-response-v3'), false);
  assert.equal(globalInstructions.includes('next_step_guide'), true);
});

test('CD-04: buildStageGuide injects only current branch guidance and profile rules only when matched', () => {
  const generalAsk = buildStageGuide({
    tool: 'start_legal_research',
    nextAction: 'ask_user',
    profiles: ['general'],
    firstSession: true,
  });
  assert.equal(generalAsk.stage, 'interview');
  assert.equal(generalAsk.profile_note, undefined);
  assert.ok(generalAsk.rules.some(r => r.includes('answer_legal_question')));
  assert.ok(generalAsk.rules.some(r => r.includes('client_session')));

  const twoHomeAsk = buildStageGuide({
    tool: 'start_legal_research',
    nextAction: 'ask_user',
    profiles: ['temporary_two_homes'],
  });
  assert.equal(twoHomeAsk.stage, 'interview');
  assert.ok(twoHomeAsk.profile_note?.includes('housing_timeline'));
  assert.ok(twoHomeAsk.profile_note?.includes('old_home_acquired'));

  const reqAssess = buildStageGuide({ tool: 'start_legal_research', nextAction: 'assess_requirements' });
  assert.equal(reqAssess.stage, 'requirements');
  assert.ok(reqAssess.rules.some(r => r.includes('requirement_assessments')));

  const retrieve = buildStageGuide({ tool: 'start_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: true, evidenceCount: 0 });
  assert.equal(retrieve.stage, 'retrieve');
  assert.ok(retrieve.rules.some(r => r.includes('run_required_legal_research')));

  const reviewReady = buildStageGuide({ tool: 'run_required_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: false, evidenceCount: 2, reasoningV2Enabled: false });
  assert.equal(reviewReady.stage, 'review');
  assert.ok(reviewReady.rules.some(r => r.includes('review_legal_reasoning')));
  assert.equal(reviewReady.rules.some(r => r.includes('prepare_reasoning_review')), false);

  const reviewReadyV2 = buildStageGuide({ tool: 'run_required_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: false, evidenceCount: 2, reasoningV2Enabled: true });
  assert.ok(reviewReadyV2.rules.some(r => r.includes('prepare_reasoning_review')));
});

test('CD-05: presentResearch attaches next_step_guide and stays <= 30,000 bytes even under heavy previews (Review Focus #3)', () => {
  const big = '가'.repeat(3_500);
  const state = {
    status: 'in_progress', research_id: '11111111-1111-4111-8111-111111111111', revision: 1, state_version: 1,
    expires_at: '2099-01-01T00:00:00Z', policy_version: 'test', pending: false, remaining_attempts: 30,
    legal_verification: 'unverified',
    plan: { issues: [{ id: 'i1', profile: 'temporary_two_homes' }] },
    interview: { next_action: 'ask_user', next_question: { question_id: 'q1', question: '취득일?' }, unresolved_count: 1, assessment_pending_count: 0 },
    retrieval_progress: { state: 'ready', pending_search_count: 0, source_gap_count: 0 },
    recovery: { available_actions: ['answer_question'] },
    review_worklist: Array.from({ length: 10 }, (_, i) => ({ candidate_id: 'c' + i, title: big })),
    requirements: Array.from({ length: 10 }, (_, i) => ({ requirement_id: 'r' + i, missing: true, status: 'required', reason: big })),
    evidence_index: Array.from({ length: 10 }, (_, i) => ({ evidence_id: 'e' + i, document_id: big })),
  };
  const out = presentResearch('start_legal_research', {}, state, { firstSession: true });
  assert.equal(out.next_step_guide.stage, 'interview');
  assert.ok(out.next_step_guide.profile_note?.includes('housing_timeline'));
  assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= 30_000);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run:
```powershell
npm run build; node --test tests/context-diet.test.mjs
```
Expected: FAIL (`Cannot find module '../dist/stageGuides.js'`).

- [ ] **Step 3: Create `src/stageGuides.ts`**

Create `src/stageGuides.ts`:

```typescript
export interface StageGuide {
  stage: 'interview' | 'requirements' | 'retrieve' | 'review' | 'page' | 'session';
  rules: string[];
  profile_note?: string;
}

export interface StageGuideContext {
  tool: string;
  nextAction?: string;
  profiles?: string[];
  retrievalAllowed?: boolean;
  pendingSearches?: number;
  missingBodies?: number;
  evidenceCount?: number;
  hasMore?: boolean;
  firstSession?: boolean;
  hasDeferredNotice?: boolean;
  reasoningV2Enabled?: boolean;
}

/**
 * Always-on MCP instructions (~500 chars).
 * Extension point: future tax-consulting mode adds 1 routing line here and its own guide entry in buildStageGuide().
 */
export const globalInstructions =
  '요청을 먼저 구분하세요. ' +
  '1) 단순 조회(법령·판례·해석례 원문, 문서번호, 시행일, 링크): 조회 도구만 바로 호출하고 사건 연구를 시작하지 마세요. 원문 인용은 괄호 예외·단서까지 보존하고 요약과 구분하세요. ' +
  '2) 조회 주의: 법제처 일련번호와 국세청 ntstDcmId를 혼용하지 말고, 감사원 심사청구 첨부는 read_tax_attachment로 읽으세요. 별표·조례·서식·집행기준 등 접힌 도구는 discover_tools/execute_tool을 사용하세요. ' +
  '3) 사건 적용 판단: start_legal_research로 시작하고 각 응답의 next_step_guide를 따르세요. 조회·구조 검사는 법률 정답 인증이 아닙니다.';

const TEMPORARY_TWO_HOMES_NOTE =
  'temporary_two_homes 프로필: housing_timeline, homes_before_new_acquisition, housing_special_exceptions와 old_home_acquired/new_home_acquired/old_home_transferred 날짜 역할을 확인하세요. 다른 주택 처분이 없으면 other_homes_disposed를 필수로 만들지 마세요.';

export function buildStageGuide(ctx: StageGuideContext): StageGuide | undefined {
  const addons: string[] = [];
  if (ctx.firstSession) {
    addons.push('응답의 client_session을 후속 연구 도구 인수에 그대로 전달하고 사용자에게 출력·요구하지 마세요.');
  }
  if (ctx.hasMore) {
    addons.push('다음 항목이 남아 있습니다. page.next_cursor를 그대로 get_legal_research에 전달해 이어 읽으세요.');
  }
  if (ctx.hasDeferredNotice) {
    addons.push('보류된 independent_notice를 기존 쟁점에 연결하려면 전체 plan 대신 update_legal_research의 scope_promotions만 제출하세요.');
  }

  if (ctx.hasMore && ctx.tool === 'get_legal_research') {
    return { stage: 'page', rules: addons };
  }

  if (ctx.nextAction === 'ask_user') {
    const hasTwoHomes = ctx.profiles?.includes('temporary_two_homes');
    return {
      stage: 'interview',
      rules: [
        'interview.next_question 하나만 자연스럽게 묻고 사용자 답변을 출처와 함께 answer_legal_question에 기록하세요.',
        '모르는 사실은 추측하지 말고 unknown, 월/연도만 알면 그 정밀도로 남기세요.',
        ...addons,
      ],
      ...(hasTwoHomes ? { profile_note: TEMPORARY_TWO_HOMES_NOTE } : {}),
    };
  }

  if (ctx.nextAction === 'assess_requirements') {
    return {
      stage: 'requirements',
      rules: [
        '미평가 요건(unresolved)의 필요성을 확보한 원문 기준으로 평가해 update_legal_research의 requirement_assessments(plan 제외)로 제출하세요.',
        '원문에 근거 없는 막연한 요건은 사용자 질문이나 유보 조건으로 남기지 마세요.',
        ...addons,
      ],
    };
  }

  const needsRetrieval = Boolean(
    ctx.retrievalAllowed && ((ctx.evidenceCount ?? 0) === 0 || (ctx.pendingSearches ?? 0) > 0 || (ctx.missingBodies ?? 0) > 0),
  );
  if (needsRetrieval) {
    return {
      stage: 'retrieve',
      rules: [
        '먼저 research_legal_sources(get_law_text/check_legal_sources)로 쟁점 조문 앵커를 확보한 뒤, run_required_legal_research(새 UUID)로 필수 판례·예규·후속 검색을 진행하세요.',
        '조회 실패·0건·부분 본문은 근거 부재나 제외(excluded)로 처리하지 마세요.',
        ...addons,
      ],
    };
  }

  if (ctx.nextAction === 'research_sources_and_review' || ctx.nextAction === 'conditional_or_withheld') {
    const rules = [
      '확보한 원문의 evidence_id(UUID)·passage_id·정확한 quote와 반론·적용 시점·범위 평가를 review_legal_reasoning에 제출하세요.',
      '결론을 막는 미확인점·유보 사유는 analysis.blocking_conditions에 requirement_ids/gap_ids로 연결하세요.',
    ];
    if (ctx.reasoningV2Enabled) {
      rules.push('해석 검수 v2: reasoning_contract_version:2와 answer_blocks 제출 후 prepare_reasoning_review → get_legal_research(view:review_packet) → submit_reasoning_review 순으로 진행하세요.');
    }
    rules.push(...addons);
    return { stage: 'review', rules };
  }

  return addons.length ? { stage: 'session', rules: addons } : undefined;
}
```

- [ ] **Step 4: Wire `buildStageGuide()` into `src/researchPresentation.ts`**

Modify `src/researchPresentation.ts`:
1. Import `buildStageGuide` from `./stageGuides.js`.
2. Update signature of `presentResearch`:
   ```typescript
   export function presentResearch(
     name: ResearchTool,
     raw: unknown,
     state: RecordValue,
     opts: { firstSession?: boolean; reasoningV2Enabled?: boolean } = {},
   ): RecordValue
   ```
3. In paged view response (lines 55–57): if `hasMore`, include `next_step_guide: buildStageGuide({ tool: name, hasMore: true })`.
4. In summary response (around line 75, BEFORE the preview trimming loop on lines 84–86):
   ```typescript
   const profiles = (state.plan?.issues ?? []).map((i: RecordValue) => i.profile).filter(Boolean);
   const hasDeferredNotice = (state.plan?.scope_review?.tracks ?? []).some(
     (t: RecordValue) => t.relation === 'independent_notice' && t.lifecycle === 'deferred' && t.issue_id === null,
   );
   const guide = buildStageGuide({
     tool: name,
     nextAction: interview.next_action,
     profiles,
     retrievalAllowed: available.includes('retrieve'),
     pendingSearches: progress.pending_search_count ?? 0,
     missingBodies: progress.missing_body_candidate_ids?.length ?? 0,
     evidenceCount: lists.evidence_index.length,
     firstSession: opts.firstSession,
     hasDeferredNotice,
     reasoningV2Enabled: opts.reasoningV2Enabled,
   });
   if (guide) out.next_step_guide = guide;
   ```
   And keep the `while (storedBytes(out) > sizeLimit && out[key].length)` loop right after so `out` always stays `<= 30_000` bytes while preserving `next_step_guide`.

- [ ] **Step 5: Run tests to verify Task 2 passes**

Run:
```powershell
npm run build; node --test tests/context-diet.test.mjs tests/research-presentation.test.mjs
```
Expected: All PASS.

- [ ] **Step 6: Commit Task 2**

```powershell
git add src/stageGuides.ts src/researchPresentation.ts tests/context-diet.test.mjs
git commit -m "feat: add modular stageGuides and dynamic next_step_guide injection"
```

---

### Task 3: Unified Meta Folding in `LegalRetrievalClient` (`src/taxLawClient.ts`)

**Files:**
- Modify: `src/taxLawClient.ts:119-174`
- Modify: `tests/taxlaw-client.test.mjs:98-110`
- Test: `tests/context-diet.test.mjs` (append unified meta tests covering Review Focus #1 and #2)

**Interfaces:**
- Consumes: `taxLawTools`, `taxLawToolNames`, `TaxLawClient`, `KoreanLawClient` inside `src/taxLawClient.ts`.
- Produces:
  - `export const FOLDED_LAW_TOOLS: ReadonlySet<string>` (`legal_analysis`, `legal_research`, `get_annexes`, `ordinance_radar`)
  - `export const FOLDED_TAXLAW_TOOLS: ReadonlySet<string>` (`search_tax_guidance`, `get_tax_guidance`, `search_tax_forms`, `search_taxlaw`, `tax_research`)
  - `LegalRetrievalClient.listTools()` returns only first-class tools (filtering out the 9 folded names) and updates `discover_tools`/`execute_tool` descriptions to include folded tools.
  - `LegalRetrievalClient.callTool('discover_tools', { intent })` searches local folded tools + delegates to `law.callTool('discover_tools', args)` (falling back gracefully if upstream fails when local matches exist).
  - `LegalRetrievalClient.callTool('execute_tool', { tool_name, params })` validates `params` is a plain object (400 `INVALID_INPUT` otherwise), routes folded taxlaw/law tools through `this.callTool(tool_name, params)` (so full `TaxLawClient` normalization & `retrievalOutcome` classification apply), and delegates unknown tool names to `law.callTool('execute_tool', args)`.
  - Direct `LegalRetrievalClient.callTool(foldedName, args)` continues working unchanged for `research_legal_sources` and `/api/analyze`.

- [ ] **Step 1: Add failing unified meta folding tests to `tests/context-diet.test.mjs`**

Append to `tests/context-diet.test.mjs`:

```javascript
import { LegalRetrievalClient, FOLDED_LAW_TOOLS, FOLDED_TAXLAW_TOOLS, taxLawTools } from '../dist/taxLawClient.js';

function retrievalFixture({ lawFailsDiscover = false } = {}) {
  const lawCalls = [];
  const taxCalls = [];
  const fakeLawTools = [
    { name: 'search_law', description: '법령 검색', inputSchema: { type: 'object' } },
    { name: 'get_law_text', description: '법령 원문', inputSchema: { type: 'object' } },
    { name: 'get_annexes', description: '별표·서식 조회', inputSchema: { type: 'object', properties: { mst: { type: 'string' } } } },
    { name: 'ordinance_radar', description: '자치법규 조례', inputSchema: { type: 'object' } },
    { name: 'legal_research', description: '법령 리서치', inputSchema: { type: 'object' } },
    { name: 'legal_analysis', description: '법령 분석', inputSchema: { type: 'object' } },
    { name: 'discover_tools', description: '전문도구 검색', inputSchema: { type: 'object', properties: { intent: { type: 'string' } }, required: ['intent'] } },
    { name: 'execute_tool', description: '전문도구 실행', inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, params: { type: 'object' } }, required: ['tool_name', 'params'] } },
  ];
  const law = {
    releaseVersion: '4.15.55',
    listTools: async () => ({ server: { name: 'korean-law', version: '4.15.55' }, tools: fakeLawTools }),
    callTool: async (name, args) => {
      lawCalls.push({ name, args });
      if (lawFailsDiscover && name === 'discover_tools') throw new Error('upstream discover offline');
      return { server: { name: 'korean-law', version: '4.15.55' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ upstream: name, args }) }] } };
    },
    close: async () => {},
  };
  const taxlaw = {
    releaseVersion: '2.1.0.post2',
    commit: 'fixture',
    listTools: async () => ({ server: { name: 'korean-taxlaw', version: '2.1.0.post2' }, tools: taxLawTools }),
    callTool: async (name, args) => {
      taxCalls.push({ name, args });
      return { server: { name: 'korean-taxlaw', version: '2.1.0.post2' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, taxTool: name, args }) }], structuredContent: { ok: true, taxTool: name, args } } };
    },
    close: async () => {},
  };
  return { client: new LegalRetrievalClient(law, taxlaw), lawCalls, taxCalls };
}

test('CD-06: LegalRetrievalClient folds 9 tools, keeps local-tax first-class, and routes folded execute_tool cleanly', async () => {
  const { client, lawCalls, taxCalls } = retrievalFixture();
  const listed = (await client.listTools()).tools.map(t => t.name);
  for (const hidden of [...FOLDED_LAW_TOOLS, ...FOLDED_TAXLAW_TOOLS]) {
    assert.equal(listed.includes(hidden), false, `${hidden} must be folded out of listTools`);
  }
  for (const localTax of ['search_local_tax_interpretations', 'search_local_tax_decisions', 'lookup_local_tax_document']) {
    assert.equal(listed.includes(localTax), true, `${localTax} must stay first-class`);
  }

  const foundForms = await client.callTool('discover_tools', { intent: '서식' });
  const textForms = foundForms.result.content.map(c => c.text).join('\n');
  assert.ok(textForms.includes('search_tax_forms'), 'discover_tools must find folded tax form tool');
  assert.ok(textForms.includes('get_annexes'), 'discover_tools must find folded law annex tool');

  const execTax = await client.callTool('execute_tool', { tool_name: 'search_tax_forms', params: { query: '양도소득세' } });
  assert.equal(taxCalls.length, 1);
  assert.equal(taxCalls[0].name, 'search_tax_forms');
  assert.equal(execTax.result.structuredContent.taxTool, 'search_tax_forms');

  await client.callTool('execute_tool', { tool_name: 'get_annexes', params: { mst: '123' } });
  assert.equal(lawCalls.at(-1).name, 'get_annexes');

  // Direct call still works for internal research harness / REST /api/analyze
  await client.callTool('search_tax_guidance', { query: '감가상각' });
  assert.equal(taxCalls.at(-1).name, 'search_tax_guidance');
});

test('CD-07: execute_tool rejects malformed params (Review Focus #1) and discover_tools survives upstream outage when folded tools match (Review Focus #2)', async () => {
  const { client, lawCalls, taxCalls } = retrievalFixture({ lawFailsDiscover: true });

  for (const badParams of [null, 'string', ['array'], 123]) {
    await assert.rejects(
      client.callTool('execute_tool', { tool_name: 'search_tax_forms', params: badParams }),
      e => e.status === 400 && e.code === 'INVALID_INPUT',
    );
  }
  assert.equal(taxCalls.length, 0, 'bad params must not call taxlaw');

  // Unknown tool delegates to korean-law-mcp execute_tool
  await client.callTool('execute_tool', { tool_name: 'ftc_decision_search', params: { query: '공정위' } });
  assert.equal(lawCalls.at(-1).name, 'execute_tool');

  // Upstream discover fails, but local folded tool match still returns cleanly
  const fallback = await client.callTool('discover_tools', { intent: '별표' });
  const joined = fallback.result.content.map(c => c.text).join('\n');
  assert.ok(joined.includes('get_annexes'));

  // Upstream discover fails AND nothing local matches -> surfaces error
  await assert.rejects(client.callTool('discover_tools', { intent: 'zzz-no-local-match-999' }), /upstream discover offline/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run:
```powershell
npm run build; node --test tests/context-diet.test.mjs
```
Expected: FAIL (`FOLDED_LAW_TOOLS` not exported from `dist/taxLawClient.js`).

- [ ] **Step 3: Implement unified meta folding in `src/taxLawClient.ts`**

Add to `src/taxLawClient.ts` (above `LegalRetrievalClient`):

```typescript
export const FOLDED_LAW_TOOLS: ReadonlySet<string> = new Set([
  'legal_analysis', 'legal_research', 'get_annexes', 'ordinance_radar',
]);
export const FOLDED_TAXLAW_TOOLS: ReadonlySet<string> = new Set([
  'search_tax_guidance', 'get_tax_guidance', 'search_tax_forms', 'search_taxlaw', 'tax_research',
]);

const FOLDED_KEYWORDS: Record<string, string[]> = {
  get_annexes: ['별표', '서식', '첨부', 'annex', 'table', 'form'],
  ordinance_radar: ['조례', '자치법규', '지자체', 'ordinance'],
  legal_research: ['법령', '리서치', '종합', 'research'],
  legal_analysis: ['법령', '분석', 'analysis'],
  search_tax_guidance: ['집행기준', '훈령', '고시', '가이드', 'guidance'],
  get_tax_guidance: ['집행기준', '본문', '원문', 'guidance'],
  search_tax_forms: ['서식', '신고서', '양식', 'form', '별지'],
  search_taxlaw: ['국세', '통합검색', '세법', 'taxlaw'],
  tax_research: ['세법', '리서치', '종합', 'tax_research'],
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v));
```

Update `LegalRetrievalClient` in `src/taxLawClient.ts`:
1. Cache folded law tool definitions seen in `base.tools` (`private foldedLawDefs = new Map<string, Tool>()`).
2. In `listTools()`:
   - Capture any tool in `base.tools` whose name is in `FOLDED_LAW_TOOLS` into `this.foldedLawDefs`.
   - Filter out `FOLDED_LAW_TOOLS` from `base.tools` and `FOLDED_TAXLAW_TOOLS` from `taxLawTools`.
   - Update `discover_tools` description to `'접힌 법령·세법 도구(별표 get_annexes, 조례 ordinance_radar, 세법 서식 search_tax_forms, 집행기준, 통합검색)와 법제처 전문도구 80+개를 의도(intent)로 검색합니다.'`
   - Update `execute_tool` description to `'discover_tools로 찾은 접힌 법령·세법 도구 또는 법제처 전문도구를 tool_name과 params로 실행합니다.'`
3. In `callTool(name, args)`:
   - Handle `name === 'execute_tool'` BEFORE outcome dispatch:
     ```typescript
     if (name === 'execute_tool') {
       const toolName = typeof args.tool_name === 'string' ? args.tool_name.trim() : '';
       const params = args.params;
       if (!toolName || !isPlainObject(params)) {
         throw new LawMcpError(400, 'INVALID_INPUT', 'execute_tool requires string tool_name and object params.');
       }
       if (FOLDED_TAXLAW_TOOLS.has(toolName) || FOLDED_LAW_TOOLS.has(toolName)) {
         return this.callTool(toolName, params);
       }
     }
     ```
   - Handle `name === 'discover_tools'` cleanly in `dispatch(name, args)`:
     ```typescript
     if (name === 'discover_tools') {
       const intent = typeof args.intent === 'string' ? args.intent.toLowerCase() : '';
       if (!this.foldedLawDefs.size) {
         try { await this.listTools(); } catch { /* ignore if law offline */ }
       }
       const foldedCandidates: Tool[] = [
         ...[...this.foldedLawDefs.values()],
         ...(this.taxlaw ? taxLawTools.filter(t => FOLDED_TAXLAW_TOOLS.has(t.name)) : []),
       ];
       const localMatches = foldedCandidates
         .filter(t => {
           if (!intent) return true;
           const tokens = intent.split(/\s+/).filter(Boolean);
           const haystack = [t.name, t.description ?? '', ...(FOLDED_KEYWORDS[t.name] ?? [])].join(' ').toLowerCase();
           return tokens.some(tok => haystack.includes(tok));
         })
         .map(t => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema }));
       try {
         const upstream = await this.law.callTool(name, args);
         if (!localMatches.length) return upstream;
         const localBlock = { type: 'text' as const, text: JSON.stringify({ folded_tools: localMatches }) };
         return { ...upstream, result: { ...upstream.result, content: [localBlock, ...upstream.result.content] } };
       } catch (error) {
         if (localMatches.length) {
           const payload = { folded_tools: localMatches, upstream_discover_unavailable: true };
           return {
             kind: 'retrieval' as const, tool: name, server: { name: 'legal-harness', version: '2.5.0' },
             retrieved_at: new Date().toISOString(),
             result: { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(payload) }], structuredContent: payload },
           };
         }
         throw error;
       }
     }
     ```
4. Update `tests/taxlaw-client.test.mjs:103` from `assert.equal((await all.listTools()).tools.length, 13);` to `assert.equal((await all.listTools()).tools.length, 8);` (1 law + 7 visible national/local tax tools).

- [ ] **Step 4: Run tests to verify Task 3 passes**

Run:
```powershell
npm run build; node --test tests/context-diet.test.mjs tests/taxlaw-client.test.mjs
```
Expected: All PASS.

- [ ] **Step 5: Commit Task 3**

```powershell
git add src/taxLawClient.ts tests/taxlaw-client.test.mjs tests/context-diet.test.mjs
git commit -m "feat: fold 9 low-frequency law/taxlaw tools behind unified discover/execute"
```

---

### Task 4: Wire Slimmed App, Delete Correction PR Feature & Unexpose MCP `validate_*`

**Files:**
- Delete: `src/corrections.ts`, `src/correctionGitHub.ts`, `src/correctionMeta.ts`, `tests/correction-pr.test.mjs`, `tests/correction-github.test.mjs`, `tests/correction-init.test.mjs`
- Modify: `src/app.ts`, `src/index.ts`, `src/setup.ts`, `src/researchReview.ts`, `src/landing.ts`, `README.md`
- Test: `tests/context-diet.test.mjs` (append full handshake budget & removal tests covering Review Focus #4 and #5)

**Interfaces:**
- Consumes: `globalInstructions` from `src/stageGuides.ts`; `publishedResearchTools` from `src/researchContracts.ts`.
- Produces:
  - `createApp()` in `src/app.ts` no longer accepts `corrections`, exposes `globalInstructions` (`<= 600` chars), serves `publishedResearchTools(reasoningV2Enabled)` (no 21× PR footer, no `validate_*` in MCP, no correction PR tools/routes), keeps REST `/api/validate` & `/api/analyze`, returns 403 `AUTH_REQUIRED` for anonymous `/api/failures`, omits `correction_pr` from `/health`, passes `{ firstSession: name === 'start_legal_research' && Boolean(scoped.token), reasoningV2Enabled }` into `presentResearch()`.

- [ ] **Step 1: Add failing end-to-end handshake budget & removal tests to `tests/context-diet.test.mjs`**

Append to `tests/context-diet.test.mjs`:

```javascript
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../dist/app.js';

test('CD-08: MCP handshake stays <= 40,000 chars, removes correction PR & MCP validate_*, and keeps REST /api/validate working (Review Focus #5)', async t => {
  const { client: retrieval } = retrievalFixture();
  const runtime = createApp({
    law: retrieval,
    env: { TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: 'diet-budget-fixture-0123456789abcdef' },
  });
  const server = createServer(runtime.app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const mcp = new Client({ name: 'diet-check', version: '1' });
  t.after(async () => { await mcp.close(); await runtime.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));

  const instructions = mcp.getInstructions() ?? '';
  assert.ok(instructions.length <= 800, `instructions expected <= 800 chars, got ${instructions.length}`);
  const listed = await mcp.listTools();
  const names = listed.tools.map(x => x.name);
  for (const gone of ['prepare_correction_pr', 'create_correction_pr', 'get_correction_pr', 'find_legal_corrections', 'validate_legal_draft', 'validate_tax_draft', 'prepare_reasoning_review', 'submit_reasoning_review']) {
    assert.equal(names.includes(gone), false, `${gone} must not appear in default MCP tools/list`);
  }
  assert.equal(names.includes('check_legal_sources'), true);
  assert.equal(names.includes('search_local_tax_interpretations'), true);

  const surface = instructions + JSON.stringify(listed.tools);
  assert.ok(surface.length <= 40_000, `MCP handshake surface expected <= 40000 chars, got ${surface.length}`);
  assert.equal(surface.includes('prepare_correction_pr'), false, 'zero PR footer strings allowed');

  // Calling removed/unexposed MCP tools returns clean error (never 500)
  for (const gone of ['prepare_correction_pr', 'validate_legal_draft', 'validate_tax_draft']) {
    const res = await mcp.callTool({ name: gone, arguments: {} });
    assert.equal(res.isError, true, `${gone} must fail over MCP`);
    assert.equal(JSON.parse(res.content[0].text).code === 'INTERNAL_ERROR', false);
  }

  // REST /api/corrections/* -> 404, anonymous /api/failures -> 403 AUTH_REQUIRED, /health omits correction_pr
  const corrRes = await fetch(base + '/api/corrections/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(corrRes.status, 404);
  const failRes = await fetch(base + '/api/failures', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(failRes.status, 403);
  assert.equal((await failRes.json()).code, 'AUTH_REQUIRED');
  const health = await (await fetch(base + '/health')).json();
  assert.equal('correction_pr' in health, false);

  // Legacy REST /api/validate & /api/analyze stay 200
  const valRes = await fetch(base + '/api/validate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft_answer: '테스트 초안' }) });
  assert.equal(valRes.status, 200);
  const anRes = await fetch(base + '/api/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '소득세법', tool: 'search_law' }) });
  assert.equal(anRes.status, 200);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run:
```powershell
npm run build; node --test tests/context-diet.test.mjs
```
Expected: FAIL (instructions > 800 chars, `prepare_correction_pr` and `validate_legal_draft` still listed).

- [ ] **Step 3: Delete Correction PR source & test files**

Run:
```powershell
Remove-Item src/corrections.ts, src/correctionGitHub.ts, src/correctionMeta.ts, tests/correction-pr.test.mjs, tests/correction-github.test.mjs, tests/correction-init.test.mjs
```

- [ ] **Step 4: Update `src/app.ts`, `src/index.ts`, `src/setup.ts`, `src/researchReview.ts`, `src/landing.ts`, `README.md`**

1. **`src/app.ts`**:
   - Remove `CorrectionService`, `correctionInputs`, `correctionInstructions`, `researchInstructions`, `requirementInstructions`, `reasoningInstructions` imports.
   - Import `globalInstructions` from `./stageGuides.js` and `publishedResearchTools` from `./researchContracts.js`.
   - Remove `corrections?: CorrectionService` from `Options`.
   - Replace `enabledResearchTools` with `const enabledResearchTools = publishedResearchTools(reasoningV2Enabled);`.
   - Update `PUBLIC_SESSION_REQUIRED` note to remove `/PR 준비` phrasing.
   - Remove `corrections` search from `retrieve()`, and remove `merged_correction_notes` / `'legal-harness/corrections'` from `CallTool` response.
   - Change anonymous `/api/failures` & `/api/failures/:id` error from `new ServiceError(410, 'USE_CORRECTION_PR')` to `new ServiceError(403, 'AUTH_REQUIRED')`.
   - Update `runResearch` to call `presentResearch(name, scoped.input, state, { firstSession: name === 'start_legal_research' && Boolean(scoped.token), reasoningV2Enabled })`.
   - Remove `corrections()`, `runCorrection()`, and `/api/corrections/{prepare,create,status}` routes.
   - Remove `correction_pr` property from `/health`.
   - Remove `prepare_correction_pr`, `create_correction_pr`, `get_correction_pr`, `find_legal_corrections`, `validate_legal_draft`, `validate_tax_draft` from `custom: Tool[]`.
   - In `mcpServer()`:
     - Set `instructions: globalInstructions`.
     - In `ListToolsRequestSchema`: remove `.map(t => ({...t, description: (t.description ?? '') + '\n반박·새 근거로...'}))` — pass upstream tools straight through without PR footer!
     - In `CallToolRequestSchema`: remove the 4 correction tool branches; remove `validate_tax_draft` and `validate_legal_draft` from the `submit_failure` branch (so calling them returns `MCP_UNKNOWN_TOOL` via `law.callTool` or an explicit `if (['validate_tax_draft', 'validate_legal_draft', 'prepare_correction_pr', 'create_correction_pr', 'get_correction_pr', 'find_legal_corrections'].includes(name)) throw new LawMcpError(400, 'MCP_UNKNOWN_TOOL', 'Unknown tool.');`).
2. **`src/index.ts`**:
   - Remove `configuredCorrectionService` import, `corrections` creation, `corrections` option in `createApp(...)`, `corrections?.start()`, and `await corrections?.close()`.
3. **`src/setup.ts`**:
   - Remove `correctionActionPaths`, `correctionInstructions`, `researchInstructions`, `reasoningInstructions` imports; import `globalInstructions` from `./stageGuides.js`.
   - Update `gptInstructions` to use `globalInstructions` + REST action usage lines without `correctionInstructions` or `validate_legal_draft`.
   - Remove `...correctionActionPaths` from `actionsSchema.paths`.
   - Remove PR sentences from `setupMarkdown` (lines 147, 197, 204, 206–207, 220).
4. **`src/researchReview.ts`**:
   - Remove `correction_suggestion` property from return object (lines 198–199).
5. **`src/landing.ts`**:
   - Remove the `<details id="improvements">...PR로 남길 수 있나요?...</details>` block (line 96).
6. **`README.md`**:
   - Update MCP context/tool summary and note that Correction PR tools and MCP `validate_*` exposure were removed in Phase 1 (while REST `/api/validate` remains for compatibility).

- [ ] **Step 5: Run `tests/context-diet.test.mjs` to verify Task 4 passes**

Run:
```powershell
npm run build; node --test tests/context-diet.test.mjs
```
Expected: All 8 tests (`CD-01`..`CD-08`) PASS.

- [ ] **Step 6: Commit Task 4**

```powershell
git add -A
git commit -m "feat: wire slim global instructions, remove correction PR, and unexpose MCP validate tools"
```

---

### Task 5: Update Existing Regression Tests & Run Full CI Verification

**Files:**
- Modify: `tests/review-regressions.test.mjs`
- Modify: `tests/public-access.test.mjs`
- Modify: `tests/research-harness.test.mjs`
- Modify: `tests/usage-wiring.test.mjs`
- Modify: `tests/usage-failures.test.mjs`
- Modify: `tests/mcp-read-queue.test.mjs`
- Modify: `scripts/package-smoke.mjs`

**Interfaces:**
- Consumes: Final Phase 1 server surface from Tasks 1–4.
- Produces: 100% green `npm run review`, `npm run review:package`, `npm run audit:runtime`, `npm run security:secrets`.

- [ ] **Step 1: Run the full suite once to capture exact failing assertions**

Run:
```powershell
npm run review
```
Expected: Only assertions referencing deleted Correction PR tools/routes, unexposed MCP `validate_*`, or `correction_pr` `/health` key fail.

- [ ] **Step 2: Update the affected test files cleanly (no weakening of active invariants)**

1. `tests/review-regressions.test.mjs`:
   - Remove `/api/corrections/create`, `/api/corrections/prepare`, `/api/corrections/status` from expected OpenAPI paths and remove the two `x-openai-isConsequential` checks on deleted correction paths.
   - Replace `catalog.tools.some(x => x.name === 'validate_tax_draft')` with `catalog.tools.some(x => x.name === 'check_legal_sources')` (and assert `validate_tax_draft` is absent).
   - Replace the MCP invalid-input call to `validate_tax_draft` with an invalid MCP call to `check_legal_sources` (`{ law_name: '' }`).
   - Keep all `GateEngine` direct unit tests and REST `/api/validate` tests intact!
2. `tests/public-access.test.mjs`:
   - Remove `CorrectionService` import, fixture wiring, and correction-PR-only test cases (`PA-06` and correction assertions).
   - Update anonymous `/api/failures` assertion from `'USE_CORRECTION_PR'` (410) to `'AUTH_REQUIRED'` (403).
3. `tests/research-harness.test.mjs`:
   - Remove `corrections` stub from fixture.
   - Update `RH-10` to assert `result.correction_suggestion === undefined` while keeping the prompt-injection protection test intact!
4. `tests/usage-wiring.test.mjs` & `tests/usage-failures.test.mjs`:
   - Switch invalid-input MCP calls from `validate_legal_draft` to `check_legal_sources` (`arguments: {}`) so MCP usage failure metering is tested on a live tool.
5. `tests/mcp-read-queue.test.mjs`:
   - Switch the custom tool queue test from `create_correction_pr` to `get_legal_research` (or `check_legal_sources`).
6. `scripts/package-smoke.mjs`:
   - Line 63: replace `t.name === 'validate_legal_draft'` with `t.name === 'check_legal_sources'` (and assert `!tools.tools.some(t => t.name === 'validate_legal_draft')`).

- [ ] **Step 3: Run full CI verification gates**

Run:
```powershell
npm run review; if ($LASTEXITCODE -eq 0) { npm run review:package }; if ($LASTEXITCODE -eq 0) { npm run audit:runtime }; if ($LASTEXITCODE -eq 0) { npm run security:secrets }
```
Expected: ALL FOUR commands exit `0` with zero failures.

- [ ] **Step 4: Commit Task 5**

```powershell
git add tests scripts
git commit -m "test: align regression suite and package smoke with Phase 1 context diet"
```

---

### Task 6: Paired Before/After Model Evaluation (`codex` CLI, 8 Scenarios) & Decision Report

**Files:**
- Create: `docs/evidence/phase1-diet-ab-report-20261218.md`
- Reference: `docs/evidence/authority-pilot-protocol-20261001.json`, `scripts/run-authority-model-pilot.py`

**Interfaces:**
- Consumes: Clean built `origin/main` (`2a26265`, Baseline) and `feat/phase1-context-diet` (Candidate) servers + local `codex` CLI.
- Produces: Recorded Before/After comparison metrics (handshake size, per-scenario pass/fail across all 8 scenarios, `INVALID_INPUT` retry counts, simple-lookup non-entry check) in `docs/evidence/phase1-diet-ab-report-20261218.md`.

- [ ] **Step 1: Record exact live handshake size for Baseline (`origin/main`) vs Candidate (`feat/phase1-context-diet`)**

Run a one-shot Node comparison against the built `dist/app.js` in `legal-harness-phase1-diet` (Candidate) vs a detached baseline checkout of `origin/main` (`2a26265`):
```powershell
node -e "
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from './dist/app.js';
import { createKoreanLawClient } from './dist/koreanLawClient.js';
import { createLegalRetrievalClient } from './dist/taxLawClient.js';
const env = { ...process.env, TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: 'measure-0123456789abcdef0123456789abcdef', TAXLAW_MCP_RELEASE_FILE: 'C:/repos/simdorei/legal_harness/.runtime/taxlaw/active.json' };
const rt = createApp({ law: createLegalRetrievalClient(createKoreanLawClient(), env), env });
const srv = createServer(rt.app); await new Promise(r => srv.listen(0, '127.0.0.1', r));
const c = new Client({ name: 'measure', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + srv.address().port + '/mcp')));
const inst = c.getInstructions() ?? ''; const tools = (await c.listTools()).tools;
console.log(JSON.stringify({ instructions_chars: inst.length, tool_count: tools.length, tools_chars: JSON.stringify(tools).length, total_chars: inst.length + JSON.stringify(tools).length }));
await c.close(); await rt.close(); srv.close();
"
```
Expected: Candidate prints `instructions_chars <= 600`, `tool_count == 23`, `total_chars <= 40000` (vs Baseline `instructions_chars == 5966`, `tool_count == 40`, `total_chars == 108171`).

- [ ] **Step 2: Run all 8 scenarios from `docs/evidence/authority-pilot-protocol-20261001.json` on Baseline (`origin/main`, v2 ON) and Candidate (`feat/phase1-context-diet`, v1 compact + dynamic guides)**

Run both arms with this same evaluator and protocol. Prepare the baseline and candidate checkouts with their own installed dependencies and builds. The runner verifies the actual v2 setting through loopback health before starting the model and records requested and observed settings in each trial. Store raw artifacts in scratch.
```powershell
$baseline = 'C:\repos\legal-harness-baseline'
$candidate = 'C:\repos\legal-harness-candidate'
$taxlaw = 'C:\repos\legal-harness-candidate\.runtime\taxlaw\active.json'
$outRoot = 'C:\scratch\phase1-ab-trials'
$scenarios = @('statute_only','raw_lookup_only','remaining_two_homes','ordinary_two_homes','amended_rule','administrative_only','provider_failure','subsequent_change')
foreach ($s in $scenarios) {
  python scripts/run-authority-model-pilot.py --target $baseline --reasoning-v2 true --scenario $s --repetition 1 --taxlaw-release $taxlaw --output "$outRoot\baseline\$s-r1"
  python scripts/run-authority-model-pilot.py --target $candidate --reasoning-v2 false --scenario $s --repetition 1 --taxlaw-release $taxlaw --output "$outRoot\candidate\$s-r1"
}
```
Use the same provider versions and settings for both arms. If the two builds pin different tax provider releases, prepare matching provider manifests and record their versions when interpreting the comparison. For any scenario showing divergence between Baseline and Candidate, run repetitions 2 and 3 to separate noise from real regressions.

- [ ] **Step 3: Analyze results & write `docs/evidence/phase1-diet-ab-report-20261218.md`**

Include:
1. Exact Before vs After handshake char & token comparison table.
2. Scenario-by-scenario table (all 8 scenarios: `statute_only`, `raw_lookup_only`, `remaining_two_homes`, `ordinary_two_homes`, `amended_rule`, `administrative_only`, `provider_failure`, `subsequent_change`) showing: case-research entry behavior, citations/coverage verdict, `INVALID_INPUT` retry count, and pass/regression verdict.
3. Explicit verdict on whether `REASONING_REVIEW_V2` remains OFF by default or needs selective follow-up, plus any observed Phase 2 tax-accuracy error modes.

- [ ] **Step 4: Commit the evaluation report**

```powershell
git add docs/evidence/phase1-diet-ab-report-20261218.md
git commit -m "docs: record Phase 1 context diet paired Before/After evaluation report"
```
