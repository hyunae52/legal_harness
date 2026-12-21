import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectResearch } from '../dist/researchReview.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

const setup = (t, provider) => {
  const f = coverageFixture(provider);
  t.after(() => f.service.close());
  return f;
};
const detail = document => ({ result: { structuredContent: { document, exactMatch: true } } });
const ruling = n => ({
  ntstDcmId: String(n).padStart(18, '0'), documentNumber: '합성-' + n, documentType: '질의회신',
  issuingAgency: '국세청', authorityLevel: 'nts_ruling', productionDate: '2025-01-02', answer: '합성 회신 원문',
});

for (const scenario of ['overlap', 'total drift', 'persistent overlap']) {
  test('follow-up pagination validates the full set before excluding the original source: ' + scenario, async t => {
    let round = 0;
    const f = setup(t, (name, args) => {
      if (name === 'get_tax_document') return detail(ruling(1));
      if (name !== 'search_tax_interpretations') return providerResponse(name, args);
      if (args.page === 1) {
        round++;
        return providerResponse(name, args, { total: 21, items: Array.from({ length: 20 }, (_, i) => ruling(i + 1)) });
      }
      if (round === 1 && scenario === 'total drift') return providerResponse(name, args, { total: 22, items: [ruling(21), ruling(22)] });
      const repeated = round === 1 || scenario === 'persistent overlap';
      return providerResponse(name, args, { total: 21, items: [ruling(repeated ? 1 : 21)] });
    });
    let state = await f.law(await f.start());
    state = await f.api('research_legal_sources', state, { tool: 'get_tax_document', arguments: { ntst_dcm_id: ruling(1).ntstDcmId },
      issue_ids: ['case'], purpose: 'support' });
    const followup = () => state.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'subsequent');
    const fetchPage = async page => {
      const step = followup().next_step;
      assert.equal(step.arguments.page, page);
      state = await f.api('research_legal_sources', state, {
        tool: step.tool, purpose: step.purpose, issue_ids: step.issue_ids, arguments: step.arguments,
      });
    };
    await fetchPage(1);
    await fetchPage(2);
    assert.equal(followup().status, 'partial');
    assert.equal(followup().gap, 'SEARCH_PAGE_SET_INCONSISTENT');
    await fetchPage(1);
    assert.equal(followup().status, 'partial');
    assert.equal(followup().attempt_ids.length, 1, 'do not reuse the old second page');
    await fetchPage(2);
    assert.equal(followup().next_step, null);
    if (scenario === 'persistent overlap') {
      assert.equal(followup().status, 'partial');
      assert.equal(followup().retry_exhausted, true);
    } else {
      assert.equal(followup().status, 'completed_with_candidates');
      assert.deepEqual(followup().attempt_ids, state.attempts.slice(-2).map(a => a.attempt_id));
      assert.equal(followup().candidate_ids.length, 20, '21 distinct hits minus the original source');
    }
  });
}

test('a follow-up hit requires a quoted body from the matching candidate and issue', async t => {
  const row = n => ({ ntstDcmId: String(n).padStart(18, '0'), documentNumber: 'CASE-' + Number(n), documentType: '판례',
    issuingAgency: '대법원', authorityLevel: 'court_case', productionDate: '2025-01-01',
    reasoning: Number(n) === 1 ? '합성 원판례의 이유' : '합성 후속 판례의 변경 이유' });
  const f = setup(t, (name, args) => {
    if (name === 'get_tax_document') return detail(row(args.ntst_dcm_id));
    if (name === 'search_tax_decisions' && args.type === 'court' && args.query === '요건')
      return providerResponse(name, args, { total: 1, items: [row(1)] });
    if (name === 'search_tax_decisions' && args.query === 'CASE-1 변경')
      return providerResponse(name, args, { total: 1, items: [row(2)] });
    return providerResponse(name, args);
  });
  const state = await f.finish(await f.law(await f.start()));
  const input = coverageReview(state), basis = input.analysis[0].legal_basis;
  const [first, later] = state.evidence.filter(e => e.tool === 'get_tax_document');
  assert.equal(later.identity.document_number, 'CASE-2');
  basis.authorities = [first, later].map(e => ({
    evidence_id: e.evidence_id, kind: 'supreme_court', disposition: 'distinguished',
    statute_evidence_ids: [basis.statutes[0].citation.evidence_id], law_version_relation: 'different_rule', reason: '합성 구법 구별',
    subsequent_review: { status: 'addressed', reason: '합성 후속 검색 대조', citations: [],
      search_attempt_ids: state.coverage.obligations.filter(o => o.purpose === 'subsequent' && o.document_key.endsWith(':' + e.document_id))
        .flatMap(o => o.attempt_ids) },
  }));
  const cite = e => ({ evidence_id: e.evidence_id, passage_id: e.passages[0].passage_id,
    quote: e.passages[0].text, relation: 'background', reason: '후속 자료 확인' });
  const review = async citations => {
    basis.authorities[0].subsequent_review.citations = citations;
    return f.service.run('review_legal_reasoning', coverageActor, input);
  };
  const missing = result => result.findings.some(item => item.code === 'SUBSEQUENT_SOURCE_REQUIRED');
  for (const refs of [[], [cite(first)], [basis.statutes[0].citation], [{ ...cite(later), quote: '없는 인용문' }]])
    assert.ok(missing(await review(refs)));
  assert.equal((await review([cite(later)])).status, 'structurally_complete');
  basis.authorities[0].subsequent_review.citations[0].bridge_reason = '다른 쟁점의 일반 법리';
  for (const change of [{ issue_ids: ['other'] }, { body_scope: 'partial' }, { revision: state.revision - 1 }]) {
    const evidence = state.evidence.map(e => e === later ? { ...e, ...change } : e);
    assert.ok(missing(inspectResearch(input, coveragePlan(), evidence, state.attempts)));
  }
});
