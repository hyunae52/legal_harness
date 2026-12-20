import assert from 'node:assert/strict';
import test from 'node:test';
import { addCandidates, candidateGaps, carryCandidates, researchCoverage } from '../dist/researchCoverage.js';
import { presentResearch } from '../dist/researchPresentation.js';
import { coverageFixture, providerResponse } from './fixtures/authority-provider.mjs';

const plan = (n, count = 12) => ({ query: '합성 취득 요건', facts: [], event_dates: [],
  issues: Array.from({ length: count }, (_, i) => ({ id: ('I' + n + '_' + i + '_').padEnd(64, 'x'),
    question: '취득 질문 ' + i, required_fact_ids: [], required_date_roles: [] })) });
const ids = p => p.issues.map(i => i.id);
async function discover(t) {
  const f = coverageFixture((name, args) => providerResponse(name, args, name === 'search_tax_decisions'
    ? { total: 1, items: [{ ntstDcmId: '123', documentNumber: '합성-2025두1', documentType: '판례',
      issuingAgency: '대법원', authorityLevel: 'court_case', title: '합성 취득 판결' }] } : {}));
  t.after(() => f.service.close());
  const p = plan(0), start = await f.start(p);
  const law = await f.api('research_legal_sources', start, { issue_ids: ids(p), purpose: 'timing',
    tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' } });
  const step = law.coverage.obligations.find(o => o.next_step?.tool === 'search_tax_decisions' && o.family === 'court').next_step;
  const state = await f.api('research_legal_sources', law, { issue_ids: ids(p), purpose: step.purpose,
    tool: step.tool, arguments: step.arguments });
  return { f, state };
}

test('repeated issue ID changes keep only current candidate bindings in requests and summaries', async t => {
  const { f, state } = await discover(t);
  const original = state.ledger.candidates[0];
  let s = state;
  for (let n = 1; n <= 40; n++) {
    s = await f.api('update_legal_research', s, { plan: plan(n) });
    const summary = presentResearch('update_legal_research', {}, s);
    assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 30_000);
    assert.deepEqual(summary.retrieval_progress.next_step.issue_ids, ids(s.plan));
    assert.deepEqual(s.review_worklist[0].issue_ids, ids(s.plan));
    assert.deepEqual(s.ledger.candidates[0].discovered_in, original.discovered_in);
    assert.equal(s.ledger.candidates[0].unmapped_issue_ids, undefined);
  }
  assert.deepEqual(s.attempts.at(-1).issue_ids, ids(state.plan));
  assert.equal(s.ledger.candidates[0].candidate_id, original.candidate_id);
});

test('restoring one omitted issue also restores its review obligation from the original discovery', async t => {
  const { f, state } = await discover(t);
  const kept = await f.api('update_legal_research', state, { plan: plan(0, 1) });
  assert.deepEqual(kept.ledger.candidates[0].issue_ids, ids(kept.plan));
  const restored = await f.api('update_legal_research', kept, { plan: plan(0, 2) });
  assert.deepEqual(restored.ledger.candidates[0].issue_ids, ids(restored.plan));
  const coverage = researchCoverage(restored.plan, restored.revision, restored.evidence, restored.attempts, restored.ledger);
  assert.ok(candidateGaps(coverage, { issue_id: ids(restored.plan)[1] }).some(g => g.code === 'CANDIDATE_BODY_REQUIRED'));
});

test('a renamed issue can be removed temporarily without losing its candidate review', async t => {
  const { f, state } = await discover(t);
  const renamed = await f.api('update_legal_research', state, { plan: plan(1, 2) });
  const kept = await f.api('update_legal_research', renamed, { plan: plan(1, 1) });
  assert.deepEqual(kept.ledger.candidates[0].issue_ids, ids(kept.plan));
  assert.deepEqual(kept.ledger.candidates[0].unmapped_issue_ids, [ids(renamed.plan)[1]]);
  const restored = await f.api('update_legal_research', kept, { plan: plan(1, 2) });
  assert.deepEqual(restored.ledger.candidates[0].issue_ids, ids(restored.plan));
  assert.equal(restored.ledger.candidates[0].unmapped_issue_ids, undefined);
  const coverage = researchCoverage(restored.plan, restored.revision, restored.evidence, restored.attempts, restored.ledger);
  assert.ok(candidateGaps(coverage, { issue_id: ids(restored.plan)[1] }).some(g => g.code === 'CANDIDATE_BODY_REQUIRED'));
});

test('out-of-scope candidates remain auditable and rediscovery binds only the new issues', async t => {
  const { state } = await discover(t);
  const changed = plan(1, 1);
  changed.issues[0].question = '별도 반대사례';
  const out = carryCandidates(state.ledger, state.plan, changed);
  assert.deepEqual(out.candidates[0].issue_ids, []);
  const gaps = candidateGaps(researchCoverage(changed, 2, [], [], out), { issue_id: ids(changed)[0] });
  assert.ok(gaps.some(g => g.code === 'CANDIDATE_SCOPE_CHANGED'));
  const next = { ...state.attempts.at(-1), revision: 2, attempt_id: 'next', issue_ids: ids(changed) };
  const rediscovered = addCandidates(out, next);
  assert.equal(rediscovered.candidates.length, 1);
  const candidate = rediscovered.candidates[0];
  assert.deepEqual(candidate.issue_ids, ids(changed));
  assert.equal(candidate.state, 'reassessment_required');
  assert.deepEqual(candidate.unmapped_issue_ids, ids(state.plan));
  assert.deepEqual(candidate.discovered_in, [...state.ledger.candidates[0].discovered_in, 'next']);
  const rebuilt = researchCoverage(changed, 2, [], [...state.attempts, next]);
  assert.deepEqual(rebuilt.candidates[0].issue_ids, ids(changed));
  const restored = carryCandidates(out, changed, state.plan);
  assert.equal(restored.candidates[0].state, 'reassessment_required');
  assert.deepEqual(restored.candidates[0].issue_ids, ids(state.plan));
});
