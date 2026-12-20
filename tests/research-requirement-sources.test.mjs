import assert from 'node:assert/strict';
import test from 'node:test';
import { ResearchService } from '../dist/research.js';
import { presentResearch } from '../dist/researchPresentation.js';
import { coverageActor, coverageFixture, coveragePlan, providerResponse } from './fixtures/authority-provider.mjs';

const planWithRequirement = () => {
  const plan = coveragePlan();
  plan.facts.push({ id: 'pendingFact', description: '합성 등록 여부', status: 'unknown', value: null, source: '' });
  plan.issues[0].required_fact_ids.push('pendingFact');
  return plan;
};
const ref = state => ({ research_id: state.research_id, expected_revision: state.revision });
const summary = state => presentResearch('get_legal_research', {}, state);
const requirementsPage = state => presentResearch('get_legal_research', { view: 'requirements' }, state);
const assessment = (state, issueId, evidence) => ({ requirement_assessments: [{
  requirement_id: state.requirements.find(r => r.issue_id === issueId && r.target.id === 'pendingFact').requirement_id,
  status: 'required', reason: '합성 원문을 확인했습니다.', basis: { kind: 'source', version: evidence.document_version, citation: {
    evidence_id: evidence.evidence_id, passage_id: evidence.passages[0].passage_id,
    quote: evidence.passages[0].text.slice(0, 100), relation: 'direct', reason: '합성 인용',
  } },
}] });

test('I3: both views give current and rebindable sources per issue and include every part once', async t => {
  const f = coverageFixture(() => ({ result: { content: [{ type: 'text', text:
    '법령명: 합성법\n시행일: 20200101\n제1조(합성 요건)\n' + '합성 등록 요건. '.repeat(1_250) }] } }),
  { limits: { maxAttempts: 1, receiptBytes: 8_192 } });
  t.after(() => f.service.close());
  const plan = planWithRequirement();
  for (const id of ['second', 'third']) plan.issues.push({ ...plan.issues[0], id });
  let state = await f.law(await f.start(plan));
  assert.ok(state.evidence.length > 1);
  assert.ok(!state.recovery.available_actions.includes('retrieve'));
  const manifest = state.manifests[0];
  const expected = {
    issues: [
      { issue_id: 'case', action: 'assess', evidence_id: state.evidence.at(-1).evidence_id },
      { issue_id: 'second', action: 'reuse', manifest_id: manifest.manifest_id },
      { issue_id: 'third', action: 'reuse', manifest_id: manifest.manifest_id },
    ],
    reuse_manifests: [{ manifest_id: manifest.manifest_id, evidence_ids: manifest.evidence_ids }],
  };
  for (const response of [summary(state), requirementsPage(state)]) {
    assert.deepEqual(response.next_step_guide.requirement_sources, expected);
    assert.equal(response.next_step_guide.stage, 'requirements');
  }
  assert.ok(Buffer.byteLength(JSON.stringify(summary(state))) <= 30_000);
  const evidence = state.evidence[0];
  await assert.rejects(f.api('update_legal_research', state, assessment(state, 'second', evidence)), { code: 'REQUIREMENT_SOURCE_SCOPE' });
  state = await f.api('reuse_legal_evidence', state, { issue_ids: ['second', 'third'], evidence_ids: expected.reuse_manifests[0].evidence_ids });
  const assessed = await f.api('update_legal_research', state, assessment(state, 'second', evidence));
  assert.equal(assessed.requirements.find(r => r.issue_id === 'second' && r.target.id === 'pendingFact').status, 'required');
});

for (const maxAttempts of [1, 2]) {
  test(`I3: mixed current and historical response is ineligible with ${maxAttempts === 1 ? 'no' : 'available'} lookup budget`, async t => {
    const service = new ResearchService({ callTool: async (tool, args) => providerResponse(tool, args) }, async () => ({
      source_access: 'available', upstream_version: 'fixture', current_result: providerResponse('get_law_text', {}).result,
      historical_observations: [{ role: 'transfer', date: '2024-03-01', source_access: 'unavailable' }],
    }), { limits: { maxAttempts } });
    t.after(() => service.close());
    const run = (name, input) => service.run(name, coverageActor, input);
    const plan = planWithRequirement();
    plan.event_dates.push({ role: 'transfer', value: '2024-03-01', precision: 'day', basis: 'provided', source: '합성 입력' });
    let state = await run('start_legal_research', { plan });
    state = await run('research_legal_sources', { ...ref(state), issue_ids: ['case'], purpose: 'timing', tool: 'check_legal_sources',
      arguments: { law_name: '합성법', law_id: '100', article: '제1조', event_dates: { transfer: '2024-03-01' } } });
    assert.equal(state.evidence[0].body_scope, 'body_returned');
    assert.equal(state.manifests[0].complete, false);
    const expected = { issues: [{ issue_id: 'case', action: maxAttempts === 1 ? 'review_with_gaps' : 'retrieve' }] };
    assert.deepEqual(summary(state).next_step_guide.requirement_sources, expected);

    state = await run('update_legal_research', { ...ref(state), expected_state_version: state.state_version, plan: state.plan });
    const guide = requirementsPage(state).next_step_guide;
    assert.equal(guide.stage, maxAttempts === 1 ? 'review' : 'requirements');
    assert.deepEqual(guide.requirement_sources, expected);
    await assert.rejects(run('reuse_legal_evidence', { ...ref(state), issue_ids: ['case'], evidence_ids: [state.evidence[0].evidence_id] }),
      { code: 'RESEARCH_REUSE_INCOMPLETE' });
  });
}

test('I3: rebindable judgments without an observed version do not count as requirement sources', async t => {
  const f = coverageFixture(() => ({ result: { content: [{ type: 'text', text:
    '기본 정보:\n사건번호: 2099두10002\n법원: 대법원\n전문:\n[합성 판결] 합성 등록 요건 판단.' }] } }));
  t.after(() => f.service.close());
  let state = await f.start(planWithRequirement());
  state = await f.api('research_legal_sources', state, { issue_ids: ['case'], purpose: 'context', tool: 'get_decision_text',
    arguments: { id: 'synthetic-judgment', domain: 'prec', full: true } });
  assert.equal(state.manifests[0].complete, true);
  assert.equal(state.evidence[0].document_version, 'unknown');
  state = await f.api('update_legal_research', state, { plan: state.plan });
  const expected = { issues: [{ issue_id: 'case', action: 'retrieve' }] };
  assert.deepEqual(requirementsPage(state).next_step_guide.requirement_sources, expected);
  state = await f.api('reuse_legal_evidence', state, { issue_ids: ['case'], evidence_ids: [state.evidence[0].evidence_id] });
  assert.deepEqual(summary(state).next_step_guide.requirement_sources, expected);
  await assert.rejects(f.api('update_legal_research', state, assessment(state, 'case', state.evidence[0])),
    { code: 'REQUIREMENT_VERSION_MISMATCH' });
});

test('I3: search availability cannot stand in for exhausted requirement receipt or body budget', async t => {
  const f = coverageFixture(() => ({ result: { content: [{ type: 'text', text:
    '기본 정보:\n사건번호: 2099두10002\n법원: 대법원\n전문:\n[합성 판결] 합성 등록 요건 판단.' }] } }),
  { limits: { maxReceipts: 1, maxAttempts: 2 } });
  t.after(() => f.service.close());
  let state = await f.start(planWithRequirement());
  state = await f.api('research_legal_sources', state, { issue_ids: ['case'], purpose: 'context', tool: 'get_decision_text',
    arguments: { id: 'synthetic-judgment', domain: 'prec', full: true } });
  assert.equal(state.evidence[0].document_version, 'unknown');
  assert.equal(state.recovery.remaining_receipts, 0);
  assert.ok(state.recovery.remaining_body_bytes > 0);
  assert.ok(state.recovery.available_actions.includes('retrieve'));

  const exhaustedBody = { ...state, recovery: { ...state.recovery, remaining_receipts: 1, remaining_body_bytes: 0 } };
  const expected = { issues: [{ issue_id: 'case', action: 'review_with_gaps' }] };
  for (const budget of [state, exhaustedBody]) {
    const status = summary(budget);
    assert.equal(status.retrieval_progress.retrieval_allowed, true);
    for (const response of [status, requirementsPage(budget)]) {
      assert.equal(response.next_step_guide.stage, 'review');
      assert.deepEqual(response.next_step_guide.requirement_sources, expected);
      assert.ok(!response.next_step_guide.rules.some(rule => rule.includes('research_legal_sources')));
    }
  }
});

test('I3: an eligible current source gets a review fallback when no new body fits', async t => {
  const f = coverageFixture(undefined, { limits: { maxReceipts: 1, maxAttempts: 2 } });
  t.after(() => f.service.close());
  const state = await f.law(await f.start(planWithRequirement()));
  assert.ok(state.recovery.available_actions.includes('retrieve'));
  assert.equal(state.recovery.remaining_receipts, 0);
  for (const response of [summary(state), requirementsPage(state)]) {
    const guide = response.next_step_guide;
    assert.equal(guide.stage, 'requirements');
    assert.equal(guide.requirement_sources.issues[0].action, 'assess');
    assert.ok(guide.rules.some(rule => rule.includes('후보가 쟁점과 관련 없으면') && rule.includes('조건부·유보')));
    assert.ok(!guide.rules.some(rule => rule.includes('research_legal_sources')));
  }
});

test('I3: each prior issue body is offered first and a removed issue needs an explicit current scope', async t => {
  const f = coverageFixture(); t.after(() => f.service.close());
  const plan = planWithRequirement();
  plan.facts.push({ id: 'retiredFact', description: '삭제할 합성 요건', status: 'unknown', value: null, source: '' });
  plan.issues.push({ ...plan.issues[0], id: 'second' }, { ...plan.issues[0], id: 'removed', required_fact_ids: ['retiredFact'] });
  const initial = await f.start(plan);
  const other = await f.api('research_legal_sources', initial, { issue_ids: ['second'], purpose: 'context', tool: 'get_law_text',
    arguments: { lawId: '200', jo: '제1조' } });
  let state = await f.law(other);
  const [secondManifest, firstManifest] = state.manifests;
  const replacement = { ...state.plan, issues: state.plan.issues.filter(i => i.id !== 'removed') };
  state = await f.api('update_legal_research', state, { plan: replacement });
  assert.ok(state.requirements.some(r => r.issue_id === 'removed' && r.scope_status === 'unmapped'));

  const guide = requirementsPage(state).next_step_guide;
  assert.deepEqual(guide.requirement_sources.issues, [
    { issue_id: 'case', action: 'reuse', manifest_id: firstManifest.manifest_id },
    { issue_id: 'second', action: 'reuse', manifest_id: secondManifest.manifest_id },
  ]);
  assert.ok(guide.rules.some(rule => rule.includes('unmapped') && rule.includes('scope_issue_id')));
});
