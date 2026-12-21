import assert from 'node:assert/strict';
import test from 'node:test';
import { getDecisionText, searchDecisions, SearchDecisionsSchema } from 'korean-law-mcp/tools/unified-decisions';
import { classifyRetrieval } from '../dist/retrievalOutcome.js';
import { coverageActor, coverageFixture, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

// Start on a tax statute: a tax-court search is a valid operation in this
// session, but cannot prove a follow-up in a different decision registry.
function fixture(t, domain, positive = false) {
  const constitutional = domain === 'constitutional';
  const number = constitutional ? '2023헌바123' : '2023-1234';
  const successor = constitutional ? '2024헌마456' : '2024-4567';
  const f = coverageFixture(async (tool, args) => {
    if (args.domain !== domain) return providerResponse(tool, args);
    if (tool === 'get_decision_text') {
      const later = args.id === '91002';
      const doc = { 사건명: '합성 결정', 사건번호: later ? successor : number,
        [constitutional ? '종국일자' : '의결일자']: later ? '20240502' : '20230120',
        [constitutional ? '결정내용' : '이유']: later ? '비교할 후속 결정' : '적용할 원 결정' };
      if (!constitutional) doc.재결청 = '중앙행정심판위원회';
      return { result: await getDecisionText({
        fetchApi: async () => JSON.stringify({ [constitutional ? 'DetcService' : 'DeccService']: doc }),
      }, args) };
    }
    const result = await searchDecisions({ fetchApi: async ({ target }) => {
      const [root, row, serial, date] = target === 'detc'
        ? ['DetcSearch', 'Detc', '헌재결정례일련번호', '종국일자']
        : ['Decc', 'decc', '행정심판재결례일련번호', '의결일자'];
      const item = '<' + row + ' id="1"><' + serial + '>91002</' + serial + '><사건명>합성 후속</사건명>'
        + '<사건번호>' + successor + '</사건번호><' + date + '>20240502</' + date + '></' + row + '>';
      return '<' + root + '><totalCnt>' + Number(positive) + '</totalCnt><page>1</page>'
        + (positive ? item : '') + '</' + root + '>';
    } }, SearchDecisionsSchema.parse(args));
    return { result: classifyRetrieval(tool, args, { name: 'law', version: '4.15.58' }, result).result };
  });
  t.after(() => f.service.close());
  const read = (s, tool, args, purpose = 'context') => f.api('research_legal_sources', s,
    { tool, arguments: args, issue_ids: ['case'], purpose });
  const start = async () => read(await f.finish(await f.law(await f.start())),
    'get_decision_text', { domain, id: '91001', full: true }, 'support');
  const review = input => f.service.run('review_legal_reasoning', coverageActor, input);
  return { ...f, start, number, read, review };
}

const subsequent = state => state.coverage.obligations.filter(o => o.purpose === 'subsequent');
function submission(state) {
  const input = coverageReview(state), a = input.analysis[0];
  const [original, later] = state.evidence.filter(e => e.tool === 'get_decision_text');
  const cite = (e, relation) => ({ evidence_id: e.evidence_id, passage_id: e.passages[0].passage_id,
    quote: e.passages[0].text.trim(), relation, reason: '합성 결정 검토' });
  a.claims[0].citations.push(cite(original, 'direct'));
  a.legal_basis.authorities = [original, later].filter(Boolean).map(e => ({
    evidence_id: e.evidence_id, kind: e.identity.kind, disposition: e === original ? 'applied' : 'distinguished',
    statute_evidence_ids: [a.legal_basis.statutes[0].citation.evidence_id], law_version_relation: 'same_rule',
    reason: '합성 결정의 적용 범위 비교', subsequent_review: {
      status: 'addressed', reason: '해당 자료군 후속 검색과 원문 대조',
      search_attempt_ids: e === original ? subsequent(state).flatMap(o => o.attempt_ids) : [],
      citations: e === original && later ? [cite(later, 'background')] : [],
    },
  }));
  return input;
}

for (const domain of ['constitutional', 'admin_appeal']) {
  test(domain + ' requires the matching registry even when other searches used the same case number', async t => {
    const f = fixture(t, domain);
    let s = await f.start();
    const query = f.number + ' 변경', unrelated = [];
    for (const [tool, args] of [
      ['search_decisions', { domain: 'precedent', query, page: 1, display: 20 }],
      ['search_tax_decisions', { type: 'court', query, page: 1, limit: 20, sort: 'latest' }],
    ]) {
      s = await f.read(s, tool, args);
      const attempt = s.attempts.at(-1);
      unrelated.push(attempt.attempt_id);
      assert.equal(attempt.search.status, 'complete');
      assert.equal(attempt.search_scope, 'exploratory');
      assert.equal(subsequent(s)[0].status, 'not_attempted');
      assert.equal(subsequent(s)[0].next_step.arguments.domain, domain);
    }
    s = await f.finish(s);
    assert.deepEqual(f.calls.filter(c => c.name === 'search_decisions' && c.args.domain === domain)
      .map(c => c.args.query), [query, f.number]);
    const unrelatedInput = submission(s);
    unrelatedInput.analysis[0].legal_basis.authorities[0].subsequent_review.search_attempt_ids = unrelated;
    const rejected = await f.review(unrelatedInput);
    assert.ok(rejected.findings.some(x => x.code === 'SUBSEQUENT_SEARCH_REQUIRED'));
    const accepted = await f.review(submission(s));
    assert.equal(accepted.status, 'structurally_complete', JSON.stringify(accepted.findings));
  });

  test(domain + ' reads the subsequent candidate in the same domain and requires its own passage', async t => {
    const f = fixture(t, domain, true);
    const s = await f.finish(await f.start());
    assert.deepEqual(f.calls.filter(c => c.name === 'get_decision_text').map(c => c.args),
      ['91001', '91002'].map(id => ({ domain, id, full: true })));
    assert.equal(subsequent(s)[0].candidate_ids.length, 1);
    const omitted = submission(s);
    omitted.analysis[0].legal_basis.authorities[0].subsequent_review.citations = [];
    const rejected = await f.review(omitted);
    assert.ok(rejected.findings.some(x => x.code === 'SUBSEQUENT_SOURCE_REQUIRED'));
    const accepted = await f.review(submission(s));
    assert.equal(accepted.status, 'structurally_complete', JSON.stringify(accepted.findings));
  });
}
