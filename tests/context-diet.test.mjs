import assert from 'node:assert/strict';
import test from 'node:test';
import { publishedResearchTools, researchSchemas, researchTools } from '../dist/researchContracts.js';
import { inputDiagnostics } from '../dist/inputDiagnostics.js';
import { buildStageGuide, globalInstructions } from '../dist/stageGuides.js';
import { presentResearch } from '../dist/researchPresentation.js';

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
