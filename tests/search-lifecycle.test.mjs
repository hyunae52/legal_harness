import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { formatHit } from '../node_modules/korean-law-mcp/build/tools/search-hits.js';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { ResearchService } from '../dist/research.js';
import { candidateGaps, researchCoverage } from '../dist/researchCoverage.js';
import { observeSearch } from '../dist/researchSearch.js';
import { classifyRetrieval } from '../dist/retrievalOutcome.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

const { nts } = JSON.parse(readFileSync(new URL('../upstreams/search-outcome-contracts.json', import.meta.url), 'utf8'));
const ask = (f, s, { tool, purpose, issue_ids, arguments: args }, overrides = {}) =>
  f.api('research_legal_sources', s, { tool, purpose, issue_ids, arguments: args, ...overrides });
const neutral = s => s.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'neutral');

for (const order of ['anchor first', 'search first', 'reuse anchor']) {
  test('an adopted precedent survives an empty refresh and ledger replay, ' + order, async t => {
    let first = true;
    const f = coverageFixture((name, args) => {
      if (name === 'search_decisions' && first) {
        first = false;
        return { result: { content: [{ type: 'text', text: '판례 검색 결과 (총 1건, 1페이지)\n[123] 합성 판결\n  사건번호: 2025두1\n  법원: 대법원\n  선고일: 2025.01.01' }] } };
      }
      return providerResponse(name, args);
    });
    t.after(() => f.service.close());
    const anchored = await f.law(await f.start()), step = anchored.retrieval_progress.next_step;
    let s = order === 'anchor first' ? anchored : order === 'reuse anchor'
      ? await f.api('update_legal_research', anchored, { plan: anchored.plan }) : await f.start();
    s = await ask(f, s, step);
    const discovery = s.attempts.at(-1);
    if (order !== 'anchor first') {
      assert.equal(discovery.search_scope, 'exploratory');
      assert.equal(s.ledger.candidates[0].discovery_role, 'exploratory');
      s = order === 'reuse anchor'
        ? await f.api('reuse_legal_evidence', s, { evidence_ids: [anchored.evidence[0].evidence_id], issue_ids: ['case'] })
        : await f.law(s);
    }
    const candidate = s.ledger.candidates[0];
    assert.equal(candidate.discovery_role, 'primary');
    assert.deepEqual(candidate.accepted_in, { [discovery.attempt_id]: [0] });
    s = await ask(f, s, step);
    assert.equal(s.attempts.at(-1).status, 'empty');
    assert.deepEqual(s.retrieval_progress.missing_body_candidate_ids, [candidate.candidate_id]);
    for (const ledger of [s.ledger, undefined]) {
      const coverage = researchCoverage(s.plan, s.revision, s.evidence, s.attempts, ledger);
      assert.equal(coverage.candidates[0].discovery_role, 'primary');
      assert.ok(candidateGaps(coverage, { issue_id: 'case' }).some(gap => gap.code === 'CANDIDATE_BODY_REQUIRED'));
    }
    const review = await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
    assert.ok(review.findings.some(g => g.code === 'CANDIDATE_BODY_REQUIRED' && g.detail === candidate.candidate_id));
  });
}

test('adoption after a grouped exploratory query binds only the matching issue', async t => {
  let first = true;
  const f = coverageFixture((name, args) => {
    if (name === 'search_tax_interpretations' && first) {
      first = false;
      return providerResponse(name, args, { total: 1, items: [{ ntstDcmId: '1', documentNumber: '합성-1' }] });
    }
    return providerResponse(name, args);
  });
  t.after(() => f.service.close());
  const plan = coveragePlan();
  plan.issues.push({ ...plan.issues[0], id: 'other', question: '별도 쟁점' });
  const step = neutral(await f.law(await f.start())).next_step;
  let s = await ask(f, await f.start(plan), step, { issue_ids: ['other', 'case'] });
  const discovery = s.attempts.at(-1);
  s = await f.law(s);
  s = await ask(f, s, step);
  const candidate = s.ledger.candidates[0];
  assert.deepEqual(candidate.issue_ids, ['case']);
  assert.deepEqual(candidate.accepted_in, { [discovery.attempt_id]: [1] });
  const revised = await f.api('update_legal_research', s, { plan });
  assert.deepEqual(revised.ledger.candidates[0].issue_ids, ['case']);
});

test('an unfinished exploratory page never becomes a persisted adoption', async t => {
  const f = coverageFixture((name, args) => name === 'search_tax_interpretations'
    ? providerResponse(name, args, { total: 21, items: Array.from({ length: 20 }, (_, i) =>
      ({ ntstDcmId: String(i + 1), documentNumber: '합성-' + i })) }) : providerResponse(name, args));
  t.after(() => f.service.close());
  const step = neutral(await f.law(await f.start())).next_step;
  const s = await f.law(await ask(f, await f.start(), step));
  assert.equal(neutral(s).next_step.arguments.page, 2);
  assert.equal(s.ledger.candidates.length, 20);
  assert.ok(s.ledger.candidates.every(c => c.discovery_role === 'exploratory' && !c.accepted_in));
  assert.ok(s.attempts.every(a => !a.confirmed_pages));
});

for (const statusCode of ['현행', '연혁']) {
  test('a rendered ' + statusCode + ' version retains the exact law name and article read', async t => {
    const f = coverageFixture((name, args) => {
      const response = providerResponse(name, args);
      if (name === 'search_law') response.result.content[0].text = '검색 결과 (총 1건):\n\n' + formatHit(1, {
        name: '소득세법', statusCode, lawId: '100', mst: '200', promDate: '20190101', effDate: '20200101', lawType: '법률',
      });
      return response;
    });
    t.after(() => f.service.close());
    const s = await f.finish(await f.law(await f.start()));
    const candidate = s.coverage.candidates.find(c => c.statute);
    assert.ok(candidate.title.includes(statusCode));
    assert.equal(candidate.statute.name, '소득세법');
    assert.deepEqual(f.calls.find(c => c.args.mst)?.args, { mst: '200', jo: '제1조' });
    assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  });
}
test('an arbitrary bracketed name is not a display status', () => {
  const row = formatHit(1, { name: '합성법 [별칭]', statusCode: '', lawId: '100', mst: '200', promDate: '20190101', lawType: '법률' });
  const result = { content: [{ type: 'text', text: '검색 결과 (총 1건):\n' + row }] };
  assert.equal(observeSearch('search_law', { query: '합성법' }, { result }).hits[0].statute.name, '합성법 [별칭]');
});

test('an observed v1 default 10 timeout cannot strand the 20-row NTS obligation', async t => {
  const f = coverageFixture((name, args) => {
    if (!name.startsWith('search_tax_')) return providerResponse(name, args);
    const proof = { contract: nts.contract, schema: nts.schema, operation: 'list_search', page: 1,
      limit: args.limit ?? 10, total: 0, returned: 0, scope_verified: true, status: 'empty_confirmed' };
    const error = args.limit === undefined ? { code: 'REQUEST_TIMEOUT' } : { code: 'NOT_FOUND', detail: { searchProof: proof } };
    const raw = { isError: true, content: [{ type: 'text', text: '[' + error.code + '] fixture' }], structuredContent: { ok: false, error } };
    return { result: classifyRetrieval(name, args, { ...nts, name: 'nts' }, raw).result };
  });
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  const step = neutral(s).next_step, { limit, ...args } = step.arguments;
  assert.equal(limit, 20);
  s = await ask(f, s, step, { arguments: args });
  const failed = s.attempts.at(-1);
  assert.equal(failed.search.page_size, 10);
  assert.equal(failed.search_scope, 'exploratory');
  assert.equal(failed.search_signature, failed.search.signature);
  assert.equal(failed.obligation_id, undefined);
  s = await ask(f, s, step, { arguments: { ...args, limit: 10 } });
  assert.equal(s.attempts.at(-1).search.signature, failed.search_signature);
  assert.equal(neutral(s).status, 'not_attempted');
  s = await f.finish(s);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  assert.equal(s.coverage.incomplete_attempts.length, 0);
  assert.equal((await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s))).status, 'structurally_complete');
});

for (const enabled of [false, true]) test('NTS timeout before a response respects the configured search mode, v1=' + enabled, async t => {
  const service = new ResearchService({
    retrievalOutcomeMode: { enabled },
    async callTool(name, args) {
      if (name === 'search_tax_interpretations') throw new LawMcpError(504, 'MCP_TIMEOUT', 'fixture');
      return providerResponse(name, args);
    },
  });
  t.after(() => service.close());
  const start = await service.run('start_legal_research', coverageActor, { plan: coveragePlan() });
  const read = (tool, args) => service.run('research_legal_sources', coverageActor, {
    research_id: start.research_id, expected_revision: start.revision, issue_ids: ['case'], purpose: 'context', tool, arguments: args,
  });
  const anchored = await read('get_law_text', { lawId: '100', jo: '제1조' });
  const step = neutral(anchored).next_step, { limit, ...args } = step.arguments;
  assert.equal(limit, 20);
  const omitted = await read(step.tool, args), ten = await read(step.tool, { ...args, limit: 10 });
  const twenty = await read(step.tool, step.arguments);
  assert.equal(omitted.attempts.at(-1).error_code, 'MCP_TIMEOUT');
  assert.equal(omitted.attempts.at(-1).search_scope, enabled ? 'exploratory' : 'required');
  assert.equal(omitted.attempts.at(-1).search_signature, (enabled ? ten : twenty).attempts.at(-1).search_signature);
  assert.notEqual(ten.attempts.at(-1).search_signature, twenty.attempts.at(-1).search_signature);
});
