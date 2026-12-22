import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { candidateGaps, nextCandidateStep, researchCoverage } from '../dist/researchCoverage.js';
import { coverageActor, coverageFixture, providerResponse } from './fixtures/authority-provider.mjs';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { ServiceError } from '../dist/contracts.js';

const ruling = n => ({
  ntstDcmId: String(n).padStart(18, '0'), documentNumber: '합성-' + n, documentType: '질의회신',
  issuingAgency: '국세청', authorityLevel: 'nts_ruling', productionDate: '2025-01-02', answer: '합성 회신 원문',
});
const firstPage = Array.from({ length: 20 }, (_, i) => i + 1);
const obligation = (state, purpose) => state.coverage.obligations.find(o => o.purpose === purpose
  && (purpose === 'counter' || o.family === 'administrative'));
const fetchPage = (f, state, purpose) => {
  const step = obligation(state, purpose).next_step;
  return f.api('research_legal_sources', state, {
    tool: step.tool, purpose: step.purpose, issue_ids: step.issue_ids, arguments: step.arguments,
  });
};

async function setup(t, search) {
  const f = coverageFixture(async (name, args) => {
    if (name === 'get_tax_document') return { result: { structuredContent: { document: ruling(1), exactMatch: true } } };
    if (name !== 'search_tax_interpretations') return providerResponse(name, args);
    const [total, numbers] = await search(args);
    return providerResponse(name, args, { total, items: numbers.map(ruling) });
  });
  t.after(() => f.service.close());
  const anchored = await f.law(await f.start());
  const state = await f.api('research_legal_sources', anchored, { tool: 'get_tax_document',
    arguments: { ntst_dcm_id: ruling(1).ntstDcmId }, issue_ids: ['case'], purpose: 'support' });
  return { f, state };
}

function assertNoRequiredBodies(state) {
  const authorities = state.evidence.filter(e => e.tool === 'get_tax_document')
    .map(e => ({ evidence_id: e.evidence_id, disposition: 'distinguished' }));
  // Raw attempts are retained. Rebuilding from them and reading the persisted
  // ledger must agree about which discoveries still require a body.
  for (const ledger of [state.ledger, undefined]) {
    const coverage = researchCoverage(state.plan, state.revision, state.evidence, state.attempts, ledger);
    assert.equal(nextCandidateStep(coverage), null);
    assert.deepEqual(candidateGaps(coverage, { issue_id: 'case', legal_basis: { authorities } }), []);
  }
}

for (const problem of ['total drift', 'overlap']) {
  test('rejected follow-up pages do not require bodies before or after recovery: ' + problem, async t => {
    let round = 0;
    const { f, state } = await setup(t, ({ page }) => {
      if (page === 1) return ++round === 1 ? [21, firstPage] : [1, [1]];
      return problem === 'total drift' ? [22, [21, 22]] : [21, [1]];
    });
    const first = await fetchPage(f, state, 'subsequent');
    const rejected = await fetchPage(f, first, 'subsequent');
    const failed = obligation(rejected, 'subsequent');
    assert.equal(failed.gap, 'SEARCH_PAGE_SET_INCONSISTENT');
    assert.deepEqual(failed.attempt_ids, []);
    assert.deepEqual(failed.candidate_ids, []);
    assertNoRequiredBodies(rejected);

    const recovered = await fetchPage(f, rejected, 'subsequent');
    const valid = obligation(recovered, 'subsequent');
    assert.equal(valid.status, 'completed_no_candidate');
    assert.deepEqual(valid.attempt_ids, [recovered.attempts.at(-1).attempt_id]);
    assert.deepEqual(valid.candidate_ids, []);
    assertNoRequiredBodies(recovered);
  });
}

test('a pending restart has no duplicate next step and an old success cannot mask its timeout', async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let round = 0;
  const { f, state } = await setup(t, async ({ page }) => {
    if (page === 2) return [21, [1]];
    if (++round === 1) return [21, firstPage];
    entered.resolve();
    await resume.promise;
    throw new LawMcpError(504, 'MCP_TIMEOUT', 'synthetic restart timeout');
  });
  const rejected = await fetchPage(f, await fetchPage(f, state, 'subsequent'), 'subsequent');
  assert.equal(obligation(rejected, 'subsequent').next_step.arguments.page, 1);
  const retry = fetchPage(f, rejected, 'subsequent');
  try {
    await entered.promise;
    const pending = await f.service.run('get_legal_research', coverageActor, { research_id: state.research_id });
    const current = obligation(pending, 'subsequent');
    assert.equal(pending.attempts.at(-1).status, 'pending');
    assert.equal(current.status, 'partial');
    assert.equal(current.next_step, null);
    assert.equal(current.gap, undefined);
    assert.deepEqual(current.attempt_ids, []);
  } finally { resume.resolve(); }
  const failed = await retry, last = failed.attempts.at(-1);
  const current = obligation(failed, 'subsequent');
  assert.equal(current.status, 'failed');
  assert.equal(current.gap, 'MCP_TIMEOUT');
  assert.equal(current.retry_exhausted, true);
  assert.equal(current.next_step, null);
  assert.deepEqual(current.attempt_ids, []);
  assert.ok(failed.coverage.incomplete_attempts.some(a => a.attempt_id === last.attempt_id));
  assert.ok(!failed.coverage.resolved_attempts.some(a => a.attempt_id === last.attempt_id));
  assertNoRequiredBodies(failed);
});

test('a coherent retry retains only validated multi-page candidates after a plan revision', async t => {
  let round = 0;
  const { f, state } = await setup(t, ({ page }) => {
    if (page === 1) { round++; return [21, firstPage]; }
    return round === 1 ? [22, [21, 22]] : [21, [21]];
  });
  let s = state;
  for (let i = 0; i < 4; i++) s = await fetchPage(f, s, 'subsequent');
  assert.equal(obligation(s, 'subsequent').status, 'completed_with_candidates');
  const revised = await f.api('update_legal_research', s, { plan: structuredClone(s.plan) });
  for (const v of [s, revised]) {
    for (const n of [2, 21, 22]) {
      const c = v.coverage.candidates.find(c => c.identity.document_number === ruling(n).documentNumber);
      assert.equal(c.discovery_role, n === 22 ? 'exploratory' : 'subsequent');
      assert.equal(v.retrieval_progress.missing_body_candidate_ids.includes(c.candidate_id), n !== 22);
    }
  }
});

test('a rejected neutral search cannot promote or discard a valid follow-up candidate', async t => {
  const { f, state } = await setup(t, ({ query, page }) => {
    if (query.includes(ruling(1).documentNumber)) return [1, [22]];
    return page === 1 ? [21, firstPage] : [22, [21, 22]];
  });
  const valid = await fetchPage(f, state, 'subsequent');
  const [id] = obligation(valid, 'subsequent').candidate_ids;
  assert.ok(id);
  const rejected = await fetchPage(f, await fetchPage(f, valid, 'neutral'), 'neutral');
  assert.equal(obligation(rejected, 'neutral').gap, 'SEARCH_PAGE_SET_INCONSISTENT');
  assert.deepEqual(obligation(rejected, 'subsequent').candidate_ids, [id]);
  assert.equal(rejected.coverage.candidates.find(c => c.candidate_id === id).discovery_role, 'subsequent');
  const coverage = researchCoverage(rejected.plan, rejected.revision, rejected.evidence, rejected.attempts, rejected.ledger);
  assert.equal(nextCandidateStep(coverage).obligation_id, id);
  assert.deepEqual(candidateGaps(coverage, { issue_id: 'case' }), [{ code: 'CANDIDATE_BODY_REQUIRED', detail: id }]);
});

test('inconsistent counter pages expose no accepted attempt IDs to reasoning review', async t => {
  const f = coverageFixture((name, args) => {
    if (name !== 'search_decisions') return providerResponse(name, args);
    const numbers = args.page === 1 ? firstPage : [21, 22];
    const rows = numbers.map(n => '[' + n + '] 합성 판례\n  사건번호: 2025두' + n + '\n  법원: 대법원\n  선고일: 20250101\n');
    const text = '판례 검색 결과 (총 ' + (20 + args.page) + '건, ' + args.page + '페이지)\n' + rows.join('');
    return { result: { content: [{ type: 'text', text }] } };
  });
  t.after(() => f.service.close());
  const first = await fetchPage(f, await f.law(await f.start()), 'counter');
  assert.deepEqual(obligation(first, 'counter').attempt_ids, [first.attempts.at(-1).attempt_id]);
  const rejected = await fetchPage(f, first, 'counter');
  const counter = obligation(rejected, 'counter');
  assert.equal(counter.gap, 'SEARCH_PAGE_SET_INCONSISTENT');
  assert.deepEqual(counter.attempt_ids, []);
  assert.deepEqual(counter.candidate_ids, []);
  assertNoRequiredBodies(rejected);
});

test('local actor-capacity refusals wait only when required retrieval remains and retain recent replay receipts', async t => {
  let denied = false, now = Date.parse('2026-12-23T00:00:00Z');
  const f = coverageFixture(undefined, { now: () => now, beforeSourceCall: () => {
    if (denied) throw new ServiceError(429, 'RATE_ACTOR_CAPACITY');
  } });
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  const before = s.recovery.remaining_attempts;
  denied = true;
  s = await f.run(s);
  assert.equal(s.recovery.retry_after_ms, 1000);
  assert.equal(s.recovery.remaining_attempts, before);
  assert.equal(s.retrieval_progress.state, 'waiting_for_retry');
  assert.equal(s.retrieval_progress.next_step, null);
  now -= 5000;
  const polled = await f.service.run('get_legal_research', coverageActor, { research_id: s.research_id });
  assert.equal(polled.recovery.retry_after_ms, 1000);
  now += 6000;
  denied = false;
  s = await f.finish(s);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');

  denied = true;
  const optional = { tool: 'search_decisions', purpose: 'context', issue_ids: ['case'],
    arguments: { domain: 'precedent', query: '합성 선택 조회' } };
  const completed = s.attempts.filter(a => a.status === 'completed').map(a => a.attempt_id);
  const dispatched = f.calls.length;
  let request_id;
  for (let i = 0; i < 48; i++) {
    request_id = randomUUID();
    s = await f.api('research_legal_sources', s, { ...optional, request_id });
    assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
    assert.equal(s.retrieval_progress.next_step, null);
  }
  assert.equal(s.recovery.retry_after_ms, 60_000);
  assert.equal(f.calls.length, dispatched);
  assert.equal(s.attempts.filter(a => a.error_code === 'RATE_ACTOR_CAPACITY').length, 32);
  assert.deepEqual(s.attempts.filter(a => a.status === 'completed').map(a => a.attempt_id), completed);
  const replay = await f.api('research_legal_sources', s, { ...optional, request_id });
  assert.equal(replay.replayed, true);
  assert.equal(replay.job.job_id, s.job.job_id);
  denied = false;
  s = await f.api('research_legal_sources', s, optional);
  assert.equal(s.job.status, 'completed');
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
});
