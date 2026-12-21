import assert from 'node:assert/strict';
import test from 'node:test';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { candidateGaps, researchCoverage } from '../dist/researchCoverage.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

const fetchStep = (f, s, step, changes = {}) => f.api('research_legal_sources', s, {
  tool: step.tool, arguments: step.arguments, issue_ids: step.issue_ids, purpose: step.purpose, ...changes,
});
const both = ['case', 'second'];
async function twoIssues(f, separateArticles = false) {
  const plan = coveragePlan();
  plan.issues.push({ ...plan.issues[0], id: 'second', question: '두 번째 합성 쟁점' });
  const s = await f.start(plan);
  const law = (state, jo, issue_ids) => fetchStep(f, state, { tool: 'get_law_text', purpose: 'timing',
    arguments: { lawId: '100', jo }, issue_ids });
  return separateArticles ? law(await f.law(s), '제2조', ['second']) : law(s, '제1조', both);
}
function timeoutOnce(t) {
  let first = true;
  const f = coverageFixture((name, args) => {
    if (name === 'search_decisions' && first) {
      first = false;
      throw new LawMcpError(504, 'MCP_TIMEOUT', 'synthetic timeout');
    }
    return providerResponse(name, args);
  });
  t.after(() => f.service.close());
  return f;
}

for (const key of ['display', 'page']) test('automatic retry resolves an omitted default: ' + key, async t => {
  const f = timeoutOnce(t);
  let s = await f.law(await f.start());
  const step = s.retrieval_progress.next_step, args = { ...step.arguments };
  delete args[key];
  s = await fetchStep(f, s, step, { arguments: args });
  const failed = s.attempts.at(-1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.search_scope, 'required');
  for (const different of [{ query: '다른 검색' }, { options: { search: 2 } }, { display: 10 }]) {
    s = await fetchStep(f, s, step, { arguments: { ...args, ...different } });
    assert.equal(s.coverage.incomplete_attempts[0].attempt_id, failed.attempt_id);
  }
  s = await f.finish(s);
  const retry = s.attempts.find(a => a.search?.signature === failed.search_signature);
  assert.notEqual(retry.arguments_hash, failed.arguments_hash);
  assert.deepEqual(s.coverage.resolved_attempts, [{ attempt_id: failed.attempt_id, resolved_by_attempt_id: retry.attempt_id }]);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  const review = await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
  assert.equal(review.status, 'structurally_complete', JSON.stringify(review.findings));
});

test('one automatic retry can cover a subset failure and another issue together', async t => {
  const f = timeoutOnce(t);
  let s = await twoIssues(f);
  const step = s.retrieval_progress.next_step;
  assert.deepEqual(step.issue_ids, both);
  s = await fetchStep(f, s, step, { issue_ids: ['case'] });
  const failed = s.attempts.at(-1);
  assert.equal(failed.status, 'failed');
  s = await f.run(s, { max_steps: 1 });
  const retry = s.attempts.at(-1);
  assert.deepEqual(retry.issue_ids, both);
  assert.deepEqual(s.coverage.incomplete_attempts, []);
  assert.deepEqual(s.coverage.resolved_attempts, [{ attempt_id: failed.attempt_id, resolved_by_attempt_id: retry.attempt_id }]);
});

test('separate retries discharge just the accepted issues and preserve the original receipt', async t => {
  const f = timeoutOnce(t);
  let s = await twoIssues(f);
  const step = s.retrieval_progress.next_step;
  s = await fetchStep(f, s, step);
  const failed = s.attempts.at(-1);
  s = await fetchStep(f, s, step, { issue_ids: ['case'] });
  const first = s.attempts.at(-1);
  assert.deepEqual(s.coverage.incomplete_attempts.map(a => a.issue_ids), [['second']]);
  assert.deepEqual(s.coverage.resolved_attempts, []);
  assert.deepEqual(s.attempts.find(a => a.attempt_id === failed.attempt_id).issue_ids, both);
  s = await fetchStep(f, s, step, { issue_ids: ['second'] });
  assert.deepEqual(s.coverage.incomplete_attempts, []);
  assert.deepEqual(s.coverage.resolved_attempts, [first, s.attempts.at(-1)].map(a => ({
    attempt_id: failed.attempt_id, resolved_by_attempt_id: a.attempt_id,
  })));
});

const ruling = n => ({ ntstDcmId: String(n).padStart(18, '0'), documentNumber: '합성-' + n,
  documentType: '질의회신', issuingAgency: '국세청', authorityLevel: 'nts_ruling', productionDate: '2025-01-01' });
const obligation = (s, issue) => s.coverage.obligations.find(o => o.issue_id === issue && o.family === 'administrative' && o.purpose === 'neutral');
const request = (f, s, issue, changes) => fetchStep(f, s, obligation(s, issue).next_step, changes);
const firstPage = Array.from({ length: 20 }, (_, i) => ruling(i + 1));

test('a retry on a subsequently rejected page set does not clear the original timeout', async t => {
  let first = true;
  const f = coverageFixture((name, args) => {
    if (name !== 'search_tax_interpretations') return providerResponse(name, args);
    if (first) { first = false; throw new LawMcpError(504, 'MCP_TIMEOUT', 'synthetic timeout'); }
    return providerResponse(name, args, args.page === 1 ? { total: 21, items: firstPage } : { total: 22, items: [ruling(21), ruling(22)] });
  });
  t.after(() => f.service.close());
  let s = await request(f, await f.law(await f.start()), 'case');
  const failed = s.attempts.at(-1);
  s = await request(f, await request(f, s, 'case'), 'case');
  assert.equal(obligation(s, 'case').gap, 'SEARCH_PAGE_SET_INCONSISTENT');
  assert.equal(s.coverage.incomplete_attempts[0].attempt_id, failed.attempt_id);
  assert.deepEqual(s.coverage.resolved_attempts, []);
});

for (const order of ['valid first', 'rejected first', 'mixed request', 'both valid']) test('bind candidate to accepted issues only: ' + order, async t => {
  let round = 0;
  const f = coverageFixture((name, args) => {
    const response = providerResponse(name, args);
    if (name === 'get_law_text' && args.jo === '제2조')
      response.result.content[0].text = response.result.content[0].text.replace('제1조', '제2조');
    if (name !== 'search_tax_interpretations') return response;
    if (args.article === '제1조') return providerResponse(name, args, { total: 1, items: [ruling(22)] });
    if (args.page === 1 && ++round === 1) return providerResponse(name, args, { total: 21, items: firstPage });
    if (args.page === 2) return providerResponse(name, args, order === 'both valid'
      ? { total: 21, items: [ruling(22)] }
      : { total: 22, items: [ruling(21), { ...ruling(22), documentNumber: '폐기한 관측' }] });
    return response;
  });
  t.after(() => f.service.close());
  let s = await twoIssues(f, true);
  if (order !== 'rejected first') {
    s = await request(f, s, 'case', order === 'mixed request' ? { issue_ids: both } : {});
    assert.deepEqual(s.review_worklist[0].issue_ids, ['case'], 'only the first issue shares this query');
  }
  s = await request(f, await request(f, s, 'second'), 'second');
  if (order !== 'both valid') {
    assert.equal(obligation(s, 'second').gap, 'SEARCH_PAGE_SET_INCONSISTENT');
    s = await request(f, await request(f, s, 'second'), 'second');
    assert.equal(obligation(s, 'second').status, 'completed_no_candidate');
  }
  if (order === 'rejected first') s = await request(f, s, 'case');
  const [id] = obligation(s, 'case').candidate_ids;
  const expected = order === 'both valid' ? both : ['case'];
  function verify(state, ledger) {
    const coverage = researchCoverage(state.plan, state.revision, state.evidence, state.attempts, ledger);
    const candidate = coverage.candidates.find(c => c.candidate_id === id);
    assert.deepEqual(candidate.issue_ids, expected);
    assert.equal(candidate.identity.document_number, ruling(22).documentNumber);
    assert.equal(candidate.identity.status, 'observed');
    assert.equal(candidate.discovered_in.length, 2);
    assert.deepEqual(both.filter(issue_id => candidateGaps(coverage, { issue_id })
      .some(g => g.code === 'CANDIDATE_BODY_REQUIRED' && g.detail === id)), expected);
    assert.deepEqual(state.review_worklist.find(c => c.candidate_id === id).issue_ids, expected);
  }
  verify(s);
  verify(s, s.ledger);
  const original = s.plan;
  s = await f.api('update_legal_research', s, { plan: original });
  verify(s, s.ledger);
  const reduced = structuredClone(original);
  reduced.issues.pop();
  s = await f.api('update_legal_research', s, { plan: reduced });
  assert.deepEqual(s.review_worklist.find(c => c.candidate_id === id).issue_ids, ['case']);
  s = await f.api('update_legal_research', s, { plan: original });
  verify(s, s.ledger);
});

test('a new shorter result cannot reopen a verified continuation timeout', async t => {
  let round = 0, continuation = 0;
  const f = coverageFixture((name, args) => {
    if (name !== 'search_tax_interpretations') return providerResponse(name, args);
    if (args.page === 1) {
      if (++round === 3) throw new LawMcpError(504, 'MCP_TIMEOUT', 'later restart');
      return providerResponse(name, args, round === 1 ? { total: 21, items: firstPage } : { total: 1, items: [ruling(1)] });
    }
    if (++continuation === 1) throw new LawMcpError(504, 'MCP_TIMEOUT', 'continuation');
    return providerResponse(name, args, { total: 21, items: [ruling(21)] });
  });
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  const first = obligation(s, 'case').next_step;
  s = await request(f, await fetchStep(f, s, first), 'case');
  const failed = s.attempts.at(-1);
  assert.equal(failed.status, 'failed');
  s = await request(f, s, 'case');
  const resolved = [{ attempt_id: failed.attempt_id, resolved_by_attempt_id: s.attempts.at(-1).attempt_id }];
  assert.deepEqual(s.coverage.resolved_attempts, resolved);
  s = await fetchStep(f, s, first);
  assert.deepEqual(obligation(s, 'case').attempt_ids, [s.attempts.at(-1).attempt_id]);
  assert.equal(obligation(s, 'case').candidate_ids.length, 1);
  assert.deepEqual(s.coverage.incomplete_attempts, []);
  assert.deepEqual(s.coverage.resolved_attempts, resolved);
  s = await fetchStep(f, s, first);
  assert.deepEqual(s.coverage.incomplete_attempts.map(a => a.attempt_id), [s.attempts.at(-1).attempt_id]);
  assert.deepEqual(s.coverage.resolved_attempts, resolved);
});

test('an automatic context search resolves the same neutral obligation attempted as support', async t => {
  const f = timeoutOnce(t);
  let s = await f.law(await f.start());
  s = await fetchStep(f, s, s.retrieval_progress.next_step, { purpose: 'support' });
  const failed = s.attempts.at(-1);
  assert.equal(failed.obligation_purpose, 'neutral');
  s = await f.run(s, { max_steps: 1 });
  const success = s.attempts.at(-1);
  assert.equal(success.purpose, 'context');
  assert.equal(success.obligation_purpose, 'neutral');
  assert.deepEqual(s.coverage.incomplete_attempts, []);
  assert.deepEqual(s.coverage.resolved_attempts, [{ attempt_id: failed.attempt_id, resolved_by_attempt_id: success.attempt_id }]);
});

test('a context search does not discharge a counter request with identical arguments', async t => {
  const f = timeoutOnce(t);
  let s = await f.law(await f.start());
  const step = s.coverage.obligations.find(o => o.purpose === 'counter').next_step;
  s = await fetchStep(f, s, step);
  const failed = s.attempts.at(-1);
  assert.equal(failed.obligation_purpose, 'counter');
  s = await fetchStep(f, s, step, { purpose: 'context' });
  assert.deepEqual(s.coverage.incomplete_attempts.map(a => a.attempt_id), [failed.attempt_id]);
  s = await fetchStep(f, s, step);
  assert.deepEqual(s.coverage.incomplete_attempts, []);
});

test('an automatic grouped MST body retry resolves an earlier timeout on just one issue', async t => {
  let first = true;
  const f = coverageFixture((name, args) => {
    if (name === 'get_law_text' && args.mst && first) {
      first = false;
      throw new LawMcpError(504, 'MCP_TIMEOUT', 'single-issue candidate');
    }
    return providerResponse(name, args);
  });
  t.after(() => f.service.close());
  let s = await twoIssues(f);
  const step = s.coverage.obligations.find(o => o.purpose === 'amendment').next_step;
  s = await fetchStep(f, s, step, { issue_ids: both });
  const c = s.coverage.candidates.find(c => c.statute);
  s = await fetchStep(f, s, { tool: 'get_law_text', arguments: { mst: c.statute.mst, jo: '제1조' }, issue_ids: ['case'],
    purpose: 'context' }, { candidate_id: c.candidate_id });
  const failed = s.attempts.at(-1);
  assert.equal(failed.error_code, 'MCP_TIMEOUT');
  s = await f.finish(s);
  const retry = s.attempts.find(a => a.status === 'completed' && a.arguments_hash === failed.arguments_hash);
  assert.deepEqual(retry.issue_ids, both);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  assert.deepEqual(s.coverage.resolved_attempts, [{ attempt_id: failed.attempt_id, resolved_by_attempt_id: retry.attempt_id }]);
  for (const change of [{ arguments_hash: 'different' }, { purpose: 'support' }, { issue_ids: ['second'] }]) {
    const attempts = s.attempts.map(a => a === retry ? { ...a, ...change } : a);
    const coverage = researchCoverage(s.plan, s.revision, s.evidence, attempts, s.ledger);
    assert.deepEqual(coverage.incomplete_attempts.map(a => a.attempt_id), [failed.attempt_id]);
  }
});
