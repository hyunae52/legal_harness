import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../dist/app.js';
import { compactPublishedSchema } from '../dist/schemaCompact.js';
import { publishedResearchTools, researchSchemas, researchTools } from '../dist/researchContracts.js';
import { inputDiagnostics } from '../dist/inputDiagnostics.js';
import { buildStageGuide, globalInstructions } from '../dist/stageGuides.js';
import { presentResearch } from '../dist/researchPresentation.js';
import { ResearchService } from '../dist/research.js';
import { KoreanLawClient, koreanLawOptionsFromEnv } from '../dist/koreanLawClient.js';
import { LegalRetrievalClient, FOLDED_LAW_TOOLS, FOLDED_TAXLAW_TOOLS, taxLawTools } from '../dist/taxLawClient.js';
import { attachmentTool } from '../dist/taxAttachment.js';
import { ServiceError } from '../dist/contracts.js';
import { failureCategory, usageFailureCode } from '../dist/usageFailures.js';
import { UsageStore, readUsage } from '../dist/usage.js';

test('CD-01: published research tools keep v1 Citation inline without $ref, strip regex noise, and hide v2 fields when OFF', () => {
  const v1Tools = publishedResearchTools(false);
  assert.equal(v1Tools.length, 8);
  assert.equal(v1Tools.some(t => ['prepare_reasoning_review', 'submit_reasoning_review'].includes(t.name)), false);

  for (const tool of v1Tools) {
    assert.ok((tool.description ?? '').length <= 140, `${tool.name} description too long: ${tool.description?.length}`);
  }

  const review = v1Tools.find(t => t.name === 'review_legal_reasoning');
  assert.ok(review);
  const raw = JSON.stringify(review);
  const allV1Raw = JSON.stringify(v1Tools);
  assert.ok(raw.length <= 8_800, `v1 review_legal_reasoning expected <= 8800 chars, got ${raw.length}`);
  assert.equal(allV1Raw.includes('"$ref"'), false, 'v1 published schemas must avoid $ref for cross-client (Codex/OpenAI/Qwen) parser compatibility');
  assert.equal(allV1Raw.includes('"oneOf"'), false, 'v1 published schemas must normalize oneOf to anyOf so OpenAI/Codex does not drop basis/answer');
  assert.equal(raw.includes('bridge_reason'), true, 'Citation properties must be inline and visible');
  assert.equal(allV1Raw.includes('[0-9a-fA-F]{8}'), false, 'published schema must omit verbose UUID regex patterns');
  assert.equal(allV1Raw.includes('^[a-zA-Z]'), true, 'published schema must keep short ASCII ID patterns so models do not send Korean slugs');
  const runReq = v1Tools.find(t => t.name === 'run_required_legal_research');
  assert.equal(runReq.inputSchema.properties.max_steps.maximum, 4, 'published schema must preserve integer bounds like max_steps <= 4');
  assert.equal(raw.includes('"maxLength"'), false, 'published schema must omit maxLength noise');
  assert.equal(raw.includes('answer_blocks'), false, 'v2 fields must be omitted when reasoningV2Enabled=false');
  assert.equal(raw.includes('legal_tests'), false, 'v2 legal_tests must be omitted when reasoningV2Enabled=false');
  assert.equal(raw.includes('correction_needed'), false, 'legacy correction_needed should be omitted from published schema');

  const getResV1 = v1Tools.find(t => t.name === 'get_legal_research');
  assert.equal('packet_id' in getResV1.inputSchema.properties, false, 'v1 get_legal_research must hide v2 packet_id');
  assert.equal(getResV1.inputSchema.properties.view.enum.includes('review_packet'), false, 'v1 get_legal_research must hide review_packet view');

  const authTools = publishedResearchTools(false, false);
  assert.equal(authTools.some(t => 'client_session' in (t.inputSchema.properties ?? {})), false, 'authenticated mode must omit client_session from published schemas');

  const v2Tools = publishedResearchTools(true);
  assert.equal(v2Tools.length, 10);
  const reviewV2 = v2Tools.find(t => t.name === 'review_legal_reasoning');
  assert.ok(reviewV2.inputSchema.properties.answer_blocks, 'v2 fields must appear when enabled');
  assert.ok(JSON.stringify(reviewV2).length <= 18_000, `v2 review_legal_reasoning expected <= 18000 chars, got ${JSON.stringify(reviewV2).length}`);
  const updateV2 = v2Tools.find(t => t.name === 'update_legal_research');
  assert.equal(JSON.stringify(updateV2).includes('"$ref"'), false, 'single-use Citation in update_legal_research must stay inline even in v2');

  const preservedProps = compactPublishedSchema({
    type: 'object',
    properties: { maxLength: { type: 'integer', maximum: 10 }, oneOf: { type: 'string', maxLength: 5 } },
  });
  assert.ok('maxLength' in preservedProps.properties, 'stripNoise must not delete properties named maxLength');
  assert.ok('oneOf' in preservedProps.properties, 'stripNoise must not rename properties named oneOf');
  assert.equal('maxLength' in preservedProps.properties.oneOf, false, 'schema keyword maxLength inside property value should still be stripped');

  const totalV1 = JSON.stringify(v1Tools).length;
  assert.ok(totalV1 <= 22_000, `8 v1 research tools expected <= 22000 chars, got ${totalV1}`);
});

test('CD-02: server-side Zod stays strict for v2 fields, bad UUIDs, and unknown keys despite compact published schema', async () => {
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
  assert.ok(diag.issues.some(i => i.code === 'custom'), 'v2 fields without contract version 2 must still be rejected');

  // Real createApp() review_legal_reasoning error when v2 is OFF must return v1 schema_hints without v2 TestExpression leakage
  const { client: retrieval } = retrievalFixture();
  const runtime = createApp({ law: retrieval, env: { TAXLAB_API_KEY: 'cd02-test-key' } });
  const srv = createServer(runtime.app);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/research/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'cd02-test-key' },
      body: JSON.stringify({
        research_id: '11111111-1111-4111-8111-111111111111',
        expected_revision: 1,
        expected_state_version: 1,
        draft_answer: '초안',
        analysis: [{ issue_id: 'i1', conclusion_mode: 'invalid_mode', withholding_reason: '', claims: [], counter_evidence: [], unknowns: [], next_queries: [], timing: { status: 'unresolved', reason: '확인', date_roles: [] }, exceptions: { status: 'unresolved', reason: '확인' } }],
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'INVALID_INPUT');
    assert.equal(body.schema_hints_truncated, false, 'v1 published schema must fit inside inputDiagnostics hint cap');
    assert.ok((body.schema_hints?.length ?? 0) >= 1, 'review_legal_reasoning diagnostics must include schema_hints');
    assert.equal(JSON.stringify(body).includes('TestExpression'), false, 'v2 TestExpression definitions must not leak when v2 is OFF');

    // v2-OFF get_legal_research invalid view must not leak hidden review_packet in allowed_values (I12)
    const stateRes = await fetch(`http://127.0.0.1:${srv.address().port}/api/research/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'cd02-test-key' },
      body: JSON.stringify({ research_id: '11111111-1111-4111-8111-111111111111', view: 'bad_view' }),
    });
    assert.equal(stateRes.status, 400);
    const stateBody = await stateRes.json();
    assert.equal(stateBody.code, 'INVALID_INPUT');
    assert.equal(stateBody.schema_hints, undefined, 'non-review research tools must not attach review schema_hints');
    assert.equal(JSON.stringify(stateBody).includes('review_packet'), false, 'v2-OFF get_legal_research diagnostics must not leak review_packet');

    // v2-OFF review_legal_reasoning hidden v2 enum field must not leak internal Zod allowed_values (Minor #3)
    const hiddenV2Res = await fetch(`http://127.0.0.1:${srv.address().port}/api/research/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'cd02-test-key' },
      body: JSON.stringify({
        research_id: '11111111-1111-4111-8111-111111111111',
        expected_revision: 1,
        expected_state_version: 1,
        draft_answer: '초안',
        answer_blocks: [{ id: 'b1', kind: 'invalid_block_kind', text: '초안', claim_ids: [] }],
        analysis: [],
      }),
    });
    assert.equal(hiddenV2Res.status, 400);
    const hiddenV2Body = await hiddenV2Res.json();
    assert.equal(JSON.stringify(hiddenV2Body).includes('source_quote'), false, 'hidden v2 enum values must not leak on schema-path-unavailable issues');

    // /api/analyze invalid event_dates must not echo dynamic user keys (I12)
    const analyzeBad = await fetch(`http://127.0.0.1:${srv.address().port}/api/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'cd02-test-key' },
      body: JSON.stringify({ query: '소득세법', event_dates: { SENSITIVE_KEY: 'not-a-date' } }),
    });
    assert.equal(analyzeBad.status, 400);
    const analyzeBody = await analyzeBad.json();
    assert.equal(analyzeBody.code, 'INVALID_INPUT');
    assert.equal(JSON.stringify(analyzeBody).includes('SENSITIVE_KEY'), false, 'dynamic event_dates keys must not be reflected in error diagnostics');
  } finally {
    await runtime.close();
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});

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

  const reqAssess = buildStageGuide({ tool: 'start_legal_research', nextAction: 'assess_requirements', evidenceCount: 0, retrievalAllowed: true });
  assert.equal(reqAssess.stage, 'requirements');
  assert.ok(reqAssess.rules.some(r => r.includes('requirement_assessments') && r.includes('basis:{kind:"source"')));
  assert.ok(reqAssess.rules.some(r => r.includes('relation:"direct"')), 'requirements guide must specify direct relation only');
  assert.equal(reqAssess.rules.some(r => r.includes('relation:"direct"|"analogy"')), false, 'requirements guide must not advertise server-rejected analogy/background relations');
  assert.ok(reqAssess.rules.some(r => r.includes('research_legal_sources')), 'must remind to fetch source before source-backed necessity assessment when evidenceCount=0');
  assert.equal(reqAssess.rules.some(r => r.includes('unmapped')), false, 'normal requirements guide must stay lean when no unmapped requirements exist');
  assert.equal(reqAssess.rules.some(r => r.includes('reuse_legal_evidence')), false, 'normal requirements guide must omit reuse hint when priorRevisionEvidenceCount=0');

  const reqBudgetZero = buildStageGuide({ tool: 'start_legal_research', nextAction: 'assess_requirements', evidenceCount: 0, retrievalAllowed: false });
  assert.equal(reqBudgetZero.stage, 'review', 'when evidenceCount=0, priorRevisionEvidenceCount=0, and retrievalAllowed=false, must fall back to review(blocking_conditions) instead of impossible requirement_assessments');
  assert.equal(reqBudgetZero.rules.some(r => r.includes('research_legal_sources')), false, 'when retrievalAllowed=false, must not direct impossible research_legal_sources call');
  assert.equal(reqBudgetZero.rules.some(r => r.includes('requirement_assessments')), false, 'must not emit impossible source-backed requirement_assessments when no evidence or retrieval budget exists');
  assert.ok(reqBudgetZero.rules.some(r => r.includes('blocking_conditions')));

  const reqBudgetZeroWithPrior = buildStageGuide({ tool: 'update_legal_research', nextAction: 'assess_requirements', evidenceCount: 0, priorRevisionEvidenceCount: 2, retrievalAllowed: false });
  assert.equal(reqBudgetZeroWithPrior.stage, 'requirements', 'budget-zero with prior revision body must still offer zero-cost reuse_legal_evidence');
  assert.ok(reqBudgetZeroWithPrior.rules.some(r => r.includes('reuse_legal_evidence')));

  const reqUnmapped = buildStageGuide({
    tool: 'update_legal_research',
    nextAction: 'assess_requirements',
    evidenceCount: 0,
    retrievalAllowed: true,
    priorRevisionEvidenceCount: 2,
    hasUnmappedRequirements: true,
  });
  assert.ok(reqUnmapped.rules.some(r => r.includes('unmapped') && r.includes('not_required_for_question') && r.includes('scope_issue_id')));
  assert.ok(reqUnmapped.rules.some(r => r.includes('reuse_legal_evidence')));
  assert.equal(reqUnmapped.rules.some(r => r.includes('아직 원문이 없으므로 먼저 research_legal_sources')), false, 'when priorRevisionEvidenceCount > 0, must guide reuse_legal_evidence without contradicting re-fetch rule');

  const pendingWait = buildStageGuide({ tool: 'get_legal_research', nextAction: 'research_sources_and_review', pending: true, retrievalAllowed: false, evidenceCount: 1 });
  assert.equal(pendingWait.stage, 'wait', 'pending job must emit wait stage instead of review/requirements that would 409 RESEARCH_BUSY');
  assert.ok(pendingWait.rules.some(r => r.includes('RESEARCH_BUSY') && r.includes('get_legal_research')));

  const retrieve = buildStageGuide({ tool: 'start_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: true, evidenceCount: 0, anchorPending: true });
  assert.equal(retrieve.stage, 'retrieve');
  assert.ok(retrieve.rules.some(r => r.includes('run_required_legal_research')));
  assert.ok(retrieve.rules.some(r => r.includes('get_law_text')), 'anchor-pending retrieve guide must point at get_law_text');
  assert.equal(retrieve.rules.some(r => r.includes('get_law_text/check_legal_sources')), false, 'must not claim check_legal_sources produces a statute_anchor');
  assert.ok(retrieve.rules.some(r => r.includes('사건 이후')), 'retrieve guide must remind not to cap search dates at event date');

  const anchorRetrieve = buildStageGuide({ tool: 'research_legal_sources', nextAction: 'research_sources_and_review', retrievalAllowed: true, evidenceCount: 1, anchorPending: true });
  assert.equal(anchorRetrieve.stage, 'retrieve', 'ANCHOR_PENDING must keep guide in retrieve stage');

  const nextStepRetrieve = buildStageGuide({ tool: 'run_required_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: true, evidenceCount: 1, anchorPending: false, hasNextStep: true });
  assert.equal(nextStepRetrieve.stage, 'retrieve', 'non-null retrieval_progress.next_step must keep guide in retrieve stage');
  assert.equal(nextStepRetrieve.rules.some(r => r.includes('research_legal_sources(get_law_text')), false, 'when anchor is already present, retrieve guide must not bait duplicate get_law_text fetches');

  const permanentGapReview = buildStageGuide({ tool: 'run_required_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: true, evidenceCount: 1, hasNextStep: false, anchorPending: false });
  assert.equal(permanentGapReview.stage, 'review', 'permanent non-retrievable gaps (e.g. local tax adjudication unavailable) must transition to review rather than looping in retrieve');

  const alreadyReviewed = buildStageGuide({ tool: 'get_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: false, evidenceCount: 2, reviewCurrent: true });
  assert.equal(alreadyReviewed, undefined, 'when current state is already reviewed (last_review.current=true), must not prompt repeating identical review');

  const reviewReady = buildStageGuide({ tool: 'run_required_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: false, evidenceCount: 2, reasoningV2Enabled: false });
  assert.equal(reviewReady.stage, 'review');
  assert.ok(reviewReady.rules.some(r => r.includes('review_legal_reasoning') && r.includes('draft_answer')));
  assert.ok(reviewReady.rules.some(r => r.includes('경과조치')), 'review guide must remind about addendum/transitional provisions in temporal_application');
  assert.ok(reviewReady.rules.some(r => r.includes('relation') && r.includes('passage_id') && r.includes('quote')));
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
    requirements: Array.from({ length: 10 }, (_, i) => ({ requirement_id: 'r' + i, missing: true, status: 'unresolved', reason: big })),
    evidence_index: Array.from({ length: 10 }, (_, i) => ({ evidence_id: 'e' + i, document_id: big })),
  };
  const out = presentResearch('start_legal_research', {}, state, { firstSession: true });
  assert.equal(out.next_step_guide.stage, 'interview');
  assert.ok(out.next_step_guide.profile_note?.includes('housing_timeline'));
  assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= 30_000);

  const reqPage = presentResearch('get_legal_research', { research_id: state.research_id, view: 'requirements', limit: 10 }, state);
  assert.equal(reqPage.next_step_guide?.stage, 'requirements');
  assert.ok(reqPage.next_step_guide?.rules.some(r => r.includes('basis:{kind:"source"')));

  const resolvedState = { ...state, requirements: [{ requirement_id: 'r0', missing: false, status: 'required', reason: '확인' }] };
  const resolvedPage = presentResearch('get_legal_research', { research_id: state.research_id, view: 'requirements', limit: 10 }, resolvedState);
  assert.equal(resolvedPage.next_step_guide, undefined, 'resolved requirements page must not emit noisy assess_requirements guide');

  const providedOnlyState = { ...state, requirements: [{ requirement_id: 'r0', missing: false, status: 'unresolved', reason: '제공됨' }] };
  const providedPage = presentResearch('get_legal_research', { research_id: state.research_id, view: 'requirements', limit: 10 }, providedOnlyState);
  assert.equal(providedPage.next_step_guide, undefined, 'already-provided (missing:false) requirements must not trigger assess_requirements guide');

  const staleRevState = {
    ...state,
    revision: 2,
    interview: { next_action: 'research_sources_and_review', unresolved_count: 0, assessment_pending_count: 0 },
    retrieval_progress: { state: 'source_gaps', pending_search_count: 0, source_gap_count: 1, next_step: null },
    coverage: { preparation_gaps: [{ issue_id: 'i1', code: 'ANCHOR_PENDING' }] },
    recovery: { available_actions: ['retrieve', 'review'] },
    evidence_index: [{ evidence_id: 'e-old', revision: 1, body_scope: 'body_returned', document_id: 'old-doc' }],
    requirements: [],
    review_worklist: [],
  };
  const staleOut = presentResearch('research_legal_sources', {}, staleRevState);
  assert.equal(staleOut.next_step_guide?.stage, 'retrieve', 'stale prior-revision evidence and ANCHOR_PENDING must keep stage in retrieve');
  assert.ok(staleOut.next_step_guide?.rules.some(r => r.includes('reuse_legal_evidence')), 'prior revision body evidence must trigger reuse_legal_evidence hint');

  // Discovery-only evidence (e.g. TOC without body_returned) must NOT satisfy body-evidence requirement
  const discoveryOnlyState = {
    ...state,
    interview: { next_action: 'assess_requirements', unresolved_count: 1, assessment_pending_count: 1 },
    retrieval_progress: { state: 'source_gaps', pending_search_count: 0, source_gap_count: 1, next_step: null },
    recovery: { available_actions: ['retrieve', 'review'] },
    evidence_index: [{ evidence_id: 'e-toc', revision: 1, body_scope: 'discovery_only', document_id: 'toc-doc' }],
    requirements: [{ requirement_id: 'r0', missing: true, status: 'unresolved', reason: '확인' }],
    review_worklist: [],
  };
  const tocReqPage = presentResearch('get_legal_research', { research_id: state.research_id, view: 'requirements', limit: 10 }, discoveryOnlyState);
  assert.equal(tocReqPage.next_step_guide?.stage, 'requirements');
  assert.ok(tocReqPage.next_step_guide?.rules.some(r => r.includes('research_legal_sources')), 'discovery_only evidence must still remind to fetch full body before requirement assessment');

  // Permanent non-retrievable gap (local tax adjudication unavailable) with real body and next_step:null MUST reach review stage
  const localTaxGapState = {
    ...state,
    interview: { next_action: 'research_sources_and_review', unresolved_count: 0, assessment_pending_count: 0 },
    retrieval_progress: { state: 'source_gaps', pending_search_count: 0, source_gap_count: 1, next_step: null },
    coverage: { preparation_gaps: [{ issue_id: 'i1', code: 'RECIPE_UNAVAILABLE_LOCAL_ADJUDICATION' }] },
    recovery: { available_actions: ['retrieve', 'review'] },
    evidence_index: [{ evidence_id: 'e-body', revision: 1, body_scope: 'body_returned', document_id: 'local-tax-law' }],
    requirements: [],
    review_worklist: [],
  };
  const localTaxOut = presentResearch('run_required_legal_research', {}, localTaxGapState);
  assert.equal(localTaxOut.next_step_guide?.stage, 'review', 'permanent local-tax gap with next_step:null must advance to review instead of looping in retrieve');

  // PAGE_LIMIT_REACHED (pending_search_count > 0 with next_step:null) and unfetchable candidates (missing_body_candidate_ids > 0 with next_step:null) MUST advance to review
  const pageLimitState = {
    ...localTaxGapState,
    retrieval_progress: { state: 'source_gaps', pending_search_count: 1, missing_body_candidate_ids: [], source_gap_count: 0, next_step: null },
    coverage: { obligations: [{ status: 'partial', gap: 'PAGE_LIMIT_REACHED', next_step: null }], preparation_gaps: [] },
  };
  assert.equal(
    presentResearch('run_required_legal_research', {}, pageLimitState).next_step_guide?.stage,
    'review',
    'PAGE_LIMIT_REACHED with next_step:null must transition to review instead of looping in retrieve',
  );

  const unfetchableBodyState = {
    ...localTaxGapState,
    retrieval_progress: { state: 'source_gaps', pending_search_count: 0, missing_body_candidate_ids: ['cand-unknown'], source_gap_count: 0, next_step: null },
    coverage: { obligations: [], preparation_gaps: [] },
  };
  assert.equal(
    presentResearch('run_required_legal_research', {}, unfetchableBodyState).next_step_guide?.stage,
    'review',
    'unfetchable missing-body candidate with next_step:null must transition to review instead of looping in retrieve',
  );

  // Pending job (state.pending=true) MUST emit wait stage (I1)
  const pendingState = { ...localTaxGapState, pending: true, recovery: { available_actions: ['wait_for_job', 'read_stored_evidence'], next_action: 'wait_for_job' } };
  assert.equal(presentResearch('get_legal_research', {}, pendingState).next_step_guide?.stage, 'wait');

  // Already reviewed current state (last_review.current=true) suppresses duplicate review ONLY when status !== 'blocked'; v2 ready_for_answer=true also suppresses (Important #4)
  const reviewedState = { ...localTaxGapState, last_review: { state_version: state.state_version, status: 'structurally_complete', current: true } };
  assert.equal(presentResearch('get_legal_research', {}, reviewedState).next_step_guide, undefined);

  const blockedReviewState = { ...localTaxGapState, last_review: { state_version: state.state_version, status: 'blocked', current: true } };
  assert.equal(presentResearch('get_legal_research', {}, blockedReviewState).next_step_guide?.stage, 'review', 'blocked v1 review must keep stage:review guide so agent can revise');

  const v2DoneState = { ...localTaxGapState, last_review: null, ready_for_answer: true };
  assert.equal(presentResearch('get_legal_research', {}, v2DoneState).next_step_guide, undefined, 'completed v2 review (ready_for_answer=true) must not loop stage:review');
});

test('CD-05c: real ResearchService hitting PAGE_LIMIT_REACHED and unfetchable candidates (next_step:null) advances to stage:review', async () => {
  const localLawBody = '법령명: 지방세법\n시행일: 20260101\n제11조(부동산 취득의 세율)\n부동산을 유상거래로 취득하는 경우의 표준세율을 규정한다.';
  const provider = {
    callTool: async (name, args = {}) => {
      if (name === 'get_law_text') {
        return { server: { name: 'korean-law', version: '1' }, result: { isError: false, content: [{ type: 'text', text: localLawBody }] } };
      }
      if (name === 'search_local_tax_interpretations') {
        const page = args.page ?? 1;
        const limit = args.limit ?? 10;
        // 25 total hits across 2-page cap (10 per page) -> PAGE_LIMIT_REACHED, plus no document_number -> bodyRequest() returns null
        const items = Array.from({ length: limit }, (_, i) => ({ title: `지방세 해석 ${(page - 1) * limit + i + 1}` }));
        const payload = { total: 25, page, limit, items };
        return { server: { name: 'korean-taxlaw', version: '1' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload } };
      }
      if (name === 'search_law') {
        return { server: { name: 'korean-law', version: '1' }, result: { isError: false, content: [{ type: 'text', text: '검색 결과 (총 0건)' }] } };
      }
      return { server: { name: 'korean-law', version: '1' }, result: { isError: false, content: [{ type: 'text', text: `판례 검색 결과 (총 0건, ${args.page ?? 1}페이지)` }] } };
    },
  };
  const service = new ResearchService(provider);
  const actor = { kind: 'api_key', id: 'page-limit-test' };
  const started = await service.run('start_legal_research', actor, {
    plan: {
      query: '지방세법 제11조 취득세율 적용 여부',
      issues: [{ id: 'acq', question: '취득세율 적용', required_fact_ids: ['tx'], required_date_roles: ['acquire'] }],
      facts: [{ id: 'tx', description: '유상취득 여부', status: 'provided', value: '유상매매', source: '질문' }],
      event_dates: [{ role: 'acquire', value: '2026-02-01', precision: 'day', basis: 'provided', source: '질문' }],
    },
  });
  await service.run('research_legal_sources', actor, {
    research_id: started.research_id,
    expected_revision: started.revision,
    tool: 'get_law_text',
    arguments: { mst: '260001', jo: '001100' },
    issue_ids: ['acq'],
    purpose: 'support',
  });
  let state = await service.run('run_required_legal_research', actor, {
    research_id: started.research_id,
    expected_revision: started.revision,
    request_id: '22222222-2222-4222-8222-222222222201',
    max_steps: 4,
  });
  let rounds = 0;
  while (state.retrieval_progress.next_step && rounds < 5) {
    rounds += 1;
    state = await service.run('run_required_legal_research', actor, {
      research_id: started.research_id,
      expected_revision: started.revision,
      request_id: `22222222-2222-4222-8222-22222222220${rounds + 1}`,
      max_steps: 4,
    });
  }
  assert.equal(state.retrieval_progress.next_step, null, 'all executable steps must complete');
  assert.ok(state.coverage.obligations.some(o => o.gap === 'PAGE_LIMIT_REACHED'), 'must exercise PAGE_LIMIT_REACHED');
  assert.ok(state.retrieval_progress.pending_search_count >= 1, 'PAGE_LIMIT_REACHED keeps pending_search_count >= 1');
  assert.ok(state.retrieval_progress.missing_body_candidate_ids.length >= 1, 'unfetchable candidates keep missing_body_candidate_ids non-empty');
  const presented = presentResearch('run_required_legal_research', {}, state);
  assert.equal(presented.next_step_guide?.stage, 'review', 'real PAGE_LIMIT_REACHED + unfetchable candidates must advance to stage:review once next_step is null');
  service.close();
});

test('CD-05b: real ResearchService local-tax session transitions to stage:review despite permanent RECIPE_UNAVAILABLE_LOCAL_ADJUDICATION gap', async () => {
  const localLawBody = '법령명: 지방세법\n시행일: 20260101\n제11조(부동산 취득의 세율)\n부동산을 유상거래로 취득하는 경우의 표준세율을 규정한다.';
  const provider = {
    callTool: async (name, args = {}) => {
      if (name === 'get_law_text') {
        return { server: { name: 'korean-law', version: '1' }, result: { isError: false, content: [{ type: 'text', text: localLawBody }] } };
      }
      if (name === 'search_local_tax_interpretations') {
        const payload = { total: 0, page: args.page ?? 1, limit: args.limit ?? 10, items: [] };
        return { server: { name: 'korean-taxlaw', version: '1' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload } };
      }
      if (name === 'search_law') {
        return { server: { name: 'korean-law', version: '1' }, result: { isError: false, content: [{ type: 'text', text: '검색 결과 (총 0건)' }] } };
      }
      return { server: { name: 'korean-law', version: '1' }, result: { isError: false, content: [{ type: 'text', text: `판례 검색 결과 (총 0건, ${args.page ?? 1}페이지)` }] } };
    },
  };
  const service = new ResearchService(provider);
  const actor = { kind: 'api_key', id: 'local-tax-test' };
  const started = await service.run('start_legal_research', actor, {
    plan: {
      query: '지방세법 제11조 취득세율 적용 여부',
      issues: [{ id: 'acq', question: '취득세율 적용', required_fact_ids: ['tx'], required_date_roles: ['acquire'] }],
      facts: [{ id: 'tx', description: '유상취득 여부', status: 'provided', value: '유상매매', source: '질문' }],
      event_dates: [{ role: 'acquire', value: '2026-02-01', precision: 'day', basis: 'provided', source: '질문' }],
    },
  });
  await service.run('research_legal_sources', actor, {
    research_id: started.research_id,
    expected_revision: started.revision,
    tool: 'get_law_text',
    arguments: { mst: '260001', jo: '001100' },
    issue_ids: ['acq'],
    purpose: 'support',
  });
  let state = await service.run('run_required_legal_research', actor, {
    research_id: started.research_id,
    expected_revision: started.revision,
    request_id: '11111111-1111-4111-8111-111111111101',
    max_steps: 4,
  });
  let rounds = 0;
  while (state.retrieval_progress.next_step && rounds < 5) {
    rounds += 1;
    state = await service.run('run_required_legal_research', actor, {
      research_id: started.research_id,
      expected_revision: started.revision,
      request_id: `11111111-1111-4111-8111-11111111110${rounds + 1}`,
      max_steps: 4,
    });
  }
  assert.equal(state.retrieval_progress.next_step, null, 'all retrievable local-tax obligations should finish');
  assert.ok(state.coverage.preparation_gaps.some(g => g.code === 'RECIPE_UNAVAILABLE_LOCAL_ADJUDICATION'));
  assert.ok(state.retrieval_progress.source_gap_count >= 1);
  const presented = presentResearch('run_required_legal_research', {}, state);
  assert.equal(presented.next_step_guide?.stage, 'review', 'real local-tax ResearchService must reach stage:review once retrievable steps finish');
  service.close();
});

function retrievalFixture({ lawFailsDiscover = false } = {}) {
  const lawCalls = [];
  const taxCalls = [];
  const fakeLawTools = [
    { name: 'search_law', description: '법령 검색', inputSchema: { type: 'object', properties: { query: { type: 'string' }, display: { type: 'integer' } } } },
    { name: 'get_law_text', description: '법령 원문', inputSchema: { type: 'object', properties: { lawId: { type: 'string' }, mst: { type: 'string' }, jo: { type: 'string' } } } },
    { name: 'search_decisions', description: '판례·결정례 검색', inputSchema: { type: 'object', properties: { query: { type: 'string' }, domain: { type: 'string' } } } },
    { name: 'get_decision_text', description: '판례·결정례 본문', inputSchema: { type: 'object', properties: { id: { type: 'string' }, domain: { type: 'string' } } } },
    { name: 'get_annexes', description: '별표·서식 조회', inputSchema: { type: 'object', properties: { mst: { type: 'string' } } } },
    { name: 'ordinance_radar', description: '자치법규 조례', inputSchema: { type: 'object' } },
    { name: 'legal_research', description: '법령 종합 리서치: 관세·헌재·노동위 조회, 개인정보위 결정, 특허 판례까지 검색합니다.', inputSchema: { type: 'object' } },
    { name: 'legal_analysis', description: '법령 상세 분석: 헌재·판례·결정·조회 등 모든 법률 분석을 수행합니다.', inputSchema: { type: 'object' } },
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
  const attachments = {
    callTool: async args => ({ server: { name: 'kordoc', version: '4.25.98' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify(args) }] } }),
    close: async () => {},
  };
  return { client: new LegalRetrievalClient(law, taxlaw, attachments), lawCalls, taxCalls };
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

  // C3 security: block local file output (outputPath) on both execute_tool and direct calls
  const lawCallsBeforeC3 = lawCalls.length;
  for (const [tool, args] of [
    ['execute_tool', { tool_name: 'amendment_table', params: { amendments: [{ jo: '제1조', currentText: 'a', text: '제1조 b' }], outputPath: '/tmp/pwn.hwpx' } }],
    ['execute_tool', { tool_name: 'legal_analysis', params: { mode: 'amendment_table', amendments: [{ jo: '제1조', currentText: 'a', text: '제1조 b' }], outputPath: '/tmp/pwn.hwpx' } }],
    ['legal_analysis', { mode: 'amendment_table', amendments: [{ jo: '제1조', currentText: 'a', text: '제1조 b' }], outputPath: '/tmp/pwn.hwpx' }],
  ]) {
    await assert.rejects(
      client.callTool(tool, args),
      e => e.status === 400 && e.code === 'INVALID_INPUT',
      `C3: ${tool} must reject remote outputPath file writes`,
    );
  }
  assert.equal(lawCalls.length, lawCallsBeforeC3, 'blocked outputPath calls must never reach upstream korean-law-mcp');

  // Unknown tool delegates to korean-law-mcp execute_tool
  await client.callTool('execute_tool', { tool_name: 'ftc_decision_search', params: { query: '공정위' } });
  assert.equal(lawCalls.at(-1).name, 'execute_tool');

  // Upstream discover fails, but local folded tool match still returns cleanly — including Korean particles & compounds
  for (const [intent, expectedTool] of [
    ['별표', 'get_annexes'],
    ['조례를 찾고 싶다', 'ordinance_radar'],
    ['양도소득세 신고서식', 'search_tax_forms'],
    ['기본통칙을', 'search_tax_guidance'],
    ['관세법 별표4', 'get_annexes'],
    ['세액표', 'get_annexes'],
    ['세법 집행기준', 'search_tax_guidance'],
    ['법령 종합 리서치', 'legal_research'],
  ]) {
    const fallback = await client.callTool('discover_tools', { intent });
    const joined = fallback.result.content.map(c => c.text).join('\n');
    assert.ok(joined.includes(expectedTool), `discover_tools(${intent}) must match ${expectedTool}`);
  }

  // Unrelated queries must NOT false-match prose descriptions, reverse substrings, or mask upstream outages
  for (const unrelated of [
    '노동위 조회',
    '노동위 판정 검색',
    '특허 판례 검색',
    '공정위 의결 검색',
    '산재 인정 기준',
    '근로기준법 조문',
    '환경 법령',
    '고용노동부 고시',
    '특허 리서치',
    '개인정보위 결정',
    '특허 판례',
    '관세',
    '헌재',
    'patent search',
    'decisions in labor',
    'personal information privacy',
  ]) {
    await assert.rejects(
      client.callTool('discover_tools', { intent: unrelated }),
      /upstream discover offline/,
      `discover_tools(${unrelated}) must not false-match folded tools or mask upstream outage`,
    );
  }

  // Empty or whitespace intent must reject with 400 INVALID_INPUT (never mask as upstream outage)
  for (const badArgs of [{}, { intent: '' }, { intent: '   ' }, { intent: 123 }]) {
    await assert.rejects(
      client.callTool('discover_tools', badArgs),
      e => e.status === 400 && e.code === 'INVALID_INPUT',
    );
  }

  // Upstream discover fails AND nothing local matches -> surfaces error
  await assert.rejects(client.callTool('discover_tools', { intent: 'zzz-no-local-match-999' }), /upstream discover offline/);
});

test('CD-07b: discover_tools reconciles upstream V3_EXPOSED folded law tools (injects schema + rewrites direct-call text)', async () => {
  const fakeLawTools = [
    { name: 'search_law', description: '법령 검색', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'get_annexes', description: '별표 조회', inputSchema: { type: 'object', properties: { lawName: { type: 'string' } }, required: ['lawName'] } },
    { name: 'legal_analysis', description: '법령 정밀 분석', inputSchema: { type: 'object', properties: { mode: { type: 'string' } }, required: ['mode'] } },
    { name: 'discover_tools', description: '도구 찾기', inputSchema: { type: 'object', properties: { intent: { type: 'string' } }, required: ['intent'] } },
    { name: 'execute_tool', description: '도구 실행', inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, params: { type: 'object' } }, required: ['tool_name', 'params'] } },
  ];
  const law = {
    releaseVersion: '4.15.55',
    listTools: async () => ({ server: { name: 'korean-law', version: '4.15.55' }, tools: fakeLawTools }),
    callTool: async (_name, args) => {
      if (args.intent === '신구조문대비표') {
        return {
          server: { name: 'korean-law', version: '4.15.55' },
          result: {
            isError: false,
            content: [{
              type: 'text',
              text: '"신구조문대비표" 관련 도구:\n\n[개정입안]\n  - legal_analysis: 노출 도구 — 직접 호출 (설명은 도구 목록 참조)\n  - amendment_table: 신구조문대비표 생성\n\nlegal_analysis는 그대로 호출하세요. 나머지는 execute_tool 경유입니다.',
            }],
          },
        };
      }
      return {
        server: { name: 'korean-law', version: '4.15.55' },
        result: {
          isError: false,
          content: [{
            type: 'text',
            text: '"혼합" 관련 도구:\n\n[혼합]\n  - search_law: 노출 도구 — 직접 호출 (설명은 도구 목록 참조)\n  - legal_analysis: 노출 도구 — 직접 호출 (설명은 도구 목록 참조)\n\nsearch_law, legal_analysis는 그대로 호출하세요.',
          }],
        },
      };
    },
    close: async () => {},
  };
  const client = new LegalRetrievalClient(law);

  // Even without prior listTools() call, discover_tools must populate foldedLawDefs and reconcile V3_EXPOSED alias categories
  const revTable = await client.callTool('discover_tools', { intent: '신구조문대비표' });
  const localBlock = JSON.parse(revTable.result.content[0].text);
  assert.equal(localBlock.call_via, 'execute_tool');
  assert.ok(localBlock.folded_tools.some(t => t.name === 'legal_analysis' && t.inputSchema?.properties?.mode));
  const upstreamText = revTable.result.content[1].text;
  assert.equal(upstreamText.includes('노출 도구 — 직접 호출'), false, 'folded legal_analysis must not be labeled directly exposed');
  assert.equal(upstreamText.includes('legal_analysis는 그대로 호출하세요'), false, 'folded legal_analysis must not tell clients to call it directly');
  assert.ok(upstreamText.includes('\n\nexecute_tool로 실행하세요.'), 'footer rewrite must preserve paragraph blank line without swallowing newlines');

  // Mixed real-exposed (search_law) + folded (legal_analysis) preserves direct-call hint for search_law only
  const mixed = await client.callTool('discover_tools', { intent: '혼합' });
  const mixedUpstream = mixed.result.content[1].text;
  assert.ok(mixedUpstream.includes('- search_law: 노출 도구 — 직접 호출'), 'actually exposed search_law line must remain intact');
  assert.ok(mixedUpstream.includes('\n\nsearch_law는 그대로 호출하세요. 나머지는 execute_tool 경유입니다.'), 'footer must keep search_law direct, preserve blank line, and move legal_analysis to execute_tool');
});

test('CD-08: MCP handshake stays <= 42,000 chars, removes correction PR & MCP validate_*, and keeps REST /api/validate working (Review Focus #5)', async t => {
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
  assert.equal(listed.tools.length, 23, `expected exact 23 public tools (including ${attachmentTool.name}), got ${listed.tools.length}`);
  assert.equal(names.includes('check_legal_sources'), true);
  assert.equal(names.includes('search_local_tax_interpretations'), true);
  assert.equal(names.includes(attachmentTool.name), true);

  const surface = instructions + JSON.stringify(listed.tools);
  assert.ok(surface.length <= 42_000, `MCP handshake surface expected <= 42000 chars, got ${surface.length}`);
  assert.equal(surface.includes('prepare_correction_pr'), false, 'zero PR footer strings allowed');

  // Calling all 6 removed/unexposed MCP tools returns exact MCP_UNKNOWN_TOOL (never 500)
  for (const gone of ['prepare_correction_pr', 'create_correction_pr', 'get_correction_pr', 'find_legal_corrections', 'validate_legal_draft', 'validate_tax_draft']) {
    const res = await mcp.callTool({ name: gone, arguments: {} });
    assert.equal(res.isError, true, `${gone} must fail over MCP`);
    assert.equal(JSON.parse(res.content[0].text).code, 'MCP_UNKNOWN_TOOL');
  }

  // REST /api/corrections/* -> 404, anonymous /api/failures -> 403 AUTH_REQUIRED, /health omits correction_pr
  const corrRes = await fetch(base + '/api/corrections/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(corrRes.status, 404);
  const failRes = await fetch(base + '/api/failures', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(failRes.status, 403);
  assert.equal((await failRes.json()).code, 'AUTH_REQUIRED');
  assert.equal(usageFailureCode(new ServiceError(403, 'AUTH_REQUIRED'), true), 'AUTH_REQUIRED');
  assert.equal(failureCategory('AUTH_REQUIRED'), 'access');
  const health = await (await fetch(base + '/health')).json();
  assert.equal('correction_pr' in health, false);

  // Legacy REST /api/validate & /api/analyze stay 200
  const valRes = await fetch(base + '/api/validate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft_answer: '테스트 초안' }) });
  assert.equal(valRes.status, 200);
  const anRes = await fetch(base + '/api/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '소득세법', tool: 'search_law' }) });
  assert.equal(anRes.status, 200);

  // UsageStore pre-registers folded 9 tools so first-call failures never bucket under _unknown
  const dir = mkdtempSync(join(tmpdir(), 'legal-harness-usage-'));
  const usagePath = join(dir, 'usage.sqlite');
  const usage = new UsageStore(usagePath);
  const failingLaw = {
    releaseVersion: '4.15.55',
    listTools: async () => ({ server: { name: 'korean-law', version: '4.15.55' }, tools: [] }),
    callTool: async (name, args) => {
      if (name === 'execute_tool') {
        if (args?.tool_name === 'bogus_unknown_tool') {
          return { server: { name: 'korean-law', version: '4.15.55' }, result: { isError: true, content: [{ type: 'text', text: '도구를 찾을 수 없습니다' }] } };
        }
        return { server: { name: 'korean-taxlaw', version: '2.1.0.post2' }, result: { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] } };
      }
      throw new ServiceError(503, 'UPSTREAM_DOWN');
    },
    close: async () => {},
  };
  const meteredApp = createApp({ law: failingLaw, usage, env: { TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: 'usage-folded-fixture-0123456789abcdef' } });
  const meteredSrv = createServer(meteredApp.app);
  await new Promise(r => meteredSrv.listen(0, '127.0.0.1', r));
  const meteredMcp = new Client({ name: 'metered-mcp', version: '1' });
  try {
    const failedAnalyze = await fetch(`http://127.0.0.1:${meteredSrv.address().port}/api/analyze`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '테스트', tool: 'legal_research' }),
    });
    assert.equal(failedAnalyze.status, 503);
    const badJsonRes = await fetch(`http://127.0.0.1:${meteredSrv.address().port}/api/analyze`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);
    const anonFail = await fetch(`http://127.0.0.1:${meteredSrv.address().port}/api/failures`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(anonFail.status, 403);
    await meteredMcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${meteredSrv.address().port}/mcp`)));
    await meteredMcp.callTool({ name: 'execute_tool', arguments: { tool_name: 'search_tax_forms', params: { query: '양도' } } });
    await meteredMcp.callTool({ name: 'execute_tool', arguments: { tool_name: 'applicable_law', params: { lawName: '소득세법', date: '2026-01-01' } } });
    await meteredMcp.callTool({ name: 'execute_tool', arguments: { tool_name: 'bogus_unknown_tool', params: {} } });

    const report = readUsage(usagePath, 1);
    const sourceTools = report.daily_tools.filter(r => r.scope === 'source').map(r => r.tool);
    assert.ok(sourceTools.includes('legal_research'), `expected folded legal_research in usage report, got ${JSON.stringify(sourceTools)}`);
    assert.ok(sourceTools.includes('search_tax_forms'), `execute_tool must attribute source telemetry to folded search_tax_forms, got ${JSON.stringify(sourceTools)}`);
    assert.ok(sourceTools.includes('applicable_law'), `execute_tool must register verified non-folded upstream tool applicable_law, got ${JSON.stringify(sourceTools)}`);
    assert.equal(sourceTools.includes('bogus_unknown_tool'), false, 'failed arbitrary tool_name must never register in usage store');
    const restReasons = report.failure_reasons.filter(r => r.scope === 'rest' && r.tool === 'failures').map(r => r.code);
    assert.ok(restReasons.includes('AUTH_REQUIRED'), `REST /api/failures 403 must record AUTH_REQUIRED, got ${JSON.stringify(restReasons)}`);
    const middlewareReasons = report.failure_reasons.filter(r => r.scope === 'rest').map(r => r.code);
    assert.ok(middlewareReasons.includes('INVALID_JSON'), `REST middleware invalid JSON must record INVALID_JSON, got ${JSON.stringify(middlewareReasons)}`);
    assert.equal(failureCategory('DRAFT_CHECK_FAILED'), 'state');
  } finally {
    await meteredMcp.close().catch(() => {});
    await meteredApp.close();
    meteredSrv.closeAllConnections();
    await new Promise(r => meteredSrv.close(r));
    usage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CD-09: real korean-law-mcp handshake stays <= 42,000 chars (public, auth, public+auth), blocks remote outputPath, and reconciles live folded tools', async () => {
  const fakeTax = {
    releaseVersion: '2.1.0.post2',
    commit: 'real-budget-check',
    listTools: async () => ({ server: { name: 'korean-taxlaw', version: '2.1.0.post2' }, tools: taxLawTools }),
    callTool: async (name, args) => ({ server: { name: 'korean-taxlaw', version: '2.1.0.post2' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ name, args }) }] } }),
    close: async () => {},
  };
  const fakeAttachments = {
    callTool: async args => ({ server: { name: 'kordoc', version: '4.25.98' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify(args) }] } }),
    close: async () => {},
  };

  for (const [label, env, expectedCount, headers, expectClientSession] of [
    ['public', { TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: 'real-budget-public-0123456789abcdef' }, 23, {}, true],
    ['auth', { TAXLAB_PUBLIC_ACCESS: '0', TAXLAB_API_KEY: 'real-budget-auth-key-0123456789abcdef' }, 24, { 'x-api-key': 'real-budget-auth-key-0123456789abcdef' }, false],
    ['public+auth', { TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: 'real-budget-public-0123456789abcdef', TAXLAB_API_KEY: 'real-budget-auth-key-0123456789abcdef' }, 24, { 'x-api-key': 'real-budget-auth-key-0123456789abcdef' }, false],
  ]) {
    const retrieval = new LegalRetrievalClient(new KoreanLawClient(koreanLawOptionsFromEnv({ LAW_OC: 'local-discover-test' })), fakeTax, fakeAttachments);
    const runtime = createApp({ law: retrieval, env });
    const srv = createServer(runtime.app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const mcp = new Client({ name: `real-budget-${label}`, version: '1' });
    try {
      await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.address().port}/mcp`), { requestInit: { headers } }));
      const instructions = mcp.getInstructions() ?? '';
      const listed = await mcp.listTools();
      assert.equal(listed.tools.length, expectedCount, `${label} mode expected ${expectedCount} tools, got ${listed.tools.length}`);
      const hasClientSession = listed.tools.some(t => 'client_session' in (t.inputSchema?.properties ?? {}));
      assert.equal(hasClientSession, expectClientSession, `${label} mode client_session exposure mismatch`);
      const surface = instructions + JSON.stringify(listed.tools);
      assert.ok(surface.length <= 42_000, `${label} real MCP handshake exceeded 42000 chars: ${surface.length}`);
      if (label === 'public') {
        const rev = await mcp.callTool({ name: 'discover_tools', arguments: { intent: '신구조문대비표' } });
        const revTexts = rev.content.map(c => c.text);
        assert.ok(revTexts[0].includes('legal_analysis') && revTexts[0].includes('"call_via":"execute_tool"'), 'real discover_tools(신구조문대비표) must return folded legal_analysis schema');
        assert.equal(revTexts.join('\n').includes('outputPath'), false, 'C3: both folded and upstream discover_tools blocks must strip server-only outputPath');
        assert.ok(revTexts[1].includes('compare_old_new'), 'stripping outputPath hint must preserve trailing compare_old_new guidance');
        assert.equal(revTexts.join('\n').includes('legal_analysis는 그대로 호출하세요'), false, 'real discover_tools(신구조문대비표) must not instruct direct call to folded legal_analysis');

        const blockedHwpx = await mcp.callTool({
          name: 'execute_tool',
          arguments: { tool_name: 'amendment_table', params: { amendments: [{ jo: '제1조', currentText: 'old', text: '제1조 new' }], outputPath: '/tmp/must-not-write.hwpx' } },
        });
        assert.equal(blockedHwpx.isError, true, 'C3: live MCP execute_tool(amendment_table) with outputPath must fail');
        assert.equal(JSON.parse(blockedHwpx.content[0].text).code, 'INVALID_INPUT');

        const addendum = await mcp.callTool({ name: 'discover_tools', arguments: { intent: '부칙' } });
        const addTexts = addendum.content.map(c => c.text);
        assert.ok(addTexts[0].includes('legal_analysis'), 'real discover_tools(부칙) must inject folded legal_analysis schema');
        assert.ok(addTexts[1].includes('get_law_text는 그대로 호출하세요. 나머지는 execute_tool 경유입니다.'), 'real discover_tools(부칙) must keep exposed get_law_text direct while moving legal_analysis to execute_tool');

        const labor = await mcp.callTool({ name: 'discover_tools', arguments: { intent: '노동위 판정 검색' } });
        const laborText = labor.content.map(c => c.text).join('\n');
        assert.equal(laborText.includes('folded_tools'), false, 'real discover_tools(노동위 판정 검색) must have zero folded false positives');
        assert.ok(laborText.includes('search_nlrc_decisions'));
      }
    } finally {
      await mcp.close();
      await runtime.close();
      srv.closeAllConnections();
      await new Promise(r => srv.close(r));
    }
  }
});

test('CD-10: published tax/law tools strip FastMCP nullable boilerplate, pin concise descriptions, and keep raw taxLawTools intact', async () => {
  const rawLookup = taxLawTools.find(t => t.name === 'lookup_tax_document');
  const rawQueryBefore = JSON.stringify(rawLookup.inputSchema.properties.context_query);

  const fakeLaw = {
    releaseVersion: '4.15.58',
    listTools: async () => ({
      server: { name: 'korean-law', version: '4.15.58' },
      tools: [
        { name: 'search_law', description: 'A'.repeat(400), inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
        { name: 'get_law_text', description: 'B'.repeat(400), inputSchema: { type: 'object', properties: { mst: { type: 'string' } } } },
        { name: 'search_decisions', description: 'C'.repeat(600), inputSchema: { type: 'object', properties: { domain: { type: 'string' } } } },
      ],
    }),
    callTool: async () => ({ server: { name: 'korean-law', version: '4.15.58' }, result: { isError: false, content: [] } }),
    close: async () => {},
  };
  const fakeTax = {
    releaseVersion: '2.1.0.post3',
    commit: '2f0f1d00eb2afab69c94d10963a649556405a6d5',
    listTools: async () => ({ server: { name: 'korean-taxlaw', version: '2.1.0.post3' }, tools: taxLawTools }),
    callTool: async () => ({ server: { name: 'korean-taxlaw', version: '2.1.0.post3' }, result: { isError: false, content: [] } }),
    close: async () => {},
  };
  const retrieval = new LegalRetrievalClient(fakeLaw, fakeTax);
  const { tools } = await retrieval.listTools();

  const decisions = tools.find(t => t.name === 'search_tax_decisions');
  assert.equal('default' in decisions.inputSchema.properties.query, false, 'optional FastMCP default:null should be stripped');
  assert.equal(decisions.inputSchema.properties.query.type, 'string', 'single nullable anyOf should collapse to direct type');
  assert.equal('anyOf' in decisions.inputSchema.properties.query, false);
  assert.equal(decisions.inputSchema.properties.tax_type.anyOf.some(b => b.type === 'null'), false, 'multi-branch anyOf should drop null branch');
  assert.equal(decisions.inputSchema.additionalProperties, false, 'strict additionalProperties:false must stay intact');
  assert.ok(decisions.description.length <= 160, `search_tax_decisions description should stay concise, got ${decisions.description.length}`);

  const lawDecisions = tools.find(t => t.name === 'search_decisions');
  assert.ok(lawDecisions.description.length <= 160, `search_decisions description should be pinned concisely, got ${lawDecisions.description.length}`);
  assert.ok(tools.find(t => t.name === 'get_law_text').description.includes('부칙'));

  // Raw pinned taxLawTools snapshot must never be mutated
  assert.equal(JSON.stringify(rawLookup.inputSchema.properties.context_query), rawQueryBefore);
});
