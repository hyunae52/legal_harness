import test from 'node:test';
import assert from 'node:assert/strict';
import { coverageFixture, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';
import { inspectResearch } from '../dist/researchReview.js';
import { documentKey } from '../dist/researchIdentity.js';

const numbers = ['합성해석-1001', '합성해석-1002'];
const followups = s => s.coverage.obligations.filter(o => o.purpose === 'subsequent');
const search = (f, s, step) => f.api('research_legal_sources', s, {
  tool: step.tool, purpose: step.purpose, arguments: step.arguments, issue_ids: step.issue_ids,
});
function localFixture(t, unprovedQuery) {
  const f = coverageFixture((name, args) => {
    if (name === 'get_law_text') return { result: { content: [{ type: 'text',
      text: '법령명: 지방세법\n시행일: 20200101\n제1조(합성 요건)\n합성 취득 요건을 확인한다.' }] } };
    if (name === 'lookup_local_tax_document') return { result: { structuredContent: { document: {
      documentId: String(100 + numbers.indexOf(args.document_number)), kind: 'interpretation',
      documentNumber: args.document_number, documentType: '행정안전부 유권해석', authorityLevel: 'local_ruling',
      registrationDate: '2025-02-03', answer: '합성 회신',
    } } } };
    if (name === 'search_local_tax_interpretations') {
      if (args.query === unprovedQuery) return { result: { isError: true, structuredContent: { error: { code: 'NOT_FOUND' } } } };
      return { result: { structuredContent: { page: 1, limit: 10, total: 0, items: [] } } };
    }
    return providerResponse(name, args);
  });
  t.after(() => f.service.close());
  return f;
}
const read = (f, s, number) => f.api('research_legal_sources', s, { tool: 'lookup_local_tax_document',
  arguments: { document_number: number }, issue_ids: ['case'], purpose: 'support' });

function reviewCodes(s, attempts) {
  const input = coverageReview(s);
  const basis = input.analysis[0].legal_basis;
  basis.authorities = s.evidence.filter(e => e.tool === 'lookup_local_tax_document').map(e => ({
    evidence_id: e.evidence_id, kind: 'administrative_interpretation', disposition: 'applied',
    statute_evidence_ids: [basis.statutes[0].citation.evidence_id], law_version_relation: 'same_rule', reason: '합성 근거',
    subsequent_review: { status: 'addressed', reason: '후속 검토', citations: [], search_attempt_ids: attempts(e) },
  }));
  return inspectResearch(input, s.plan, s.evidence, s.attempts, s.ledger, s.requirements).findings.map(f => f.code);
}

test('OLTA: ordinary article searches cannot stand in for either ruling’s subsequent history', async t => {
  const f = localFixture(t);
  let s = await f.law(await f.start());
  const neutral = () => s.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'neutral');
  s = await search(f, s, neutral().next_step);
  s = await search(f, s, neutral().next_step);
  const ordinaryIds = neutral().attempt_ids;
  assert.equal(ordinaryIds.length, 2);
  for (const number of numbers) s = await read(f, s, number);
  assert.deepEqual(followups(s).map(o => o.status), ['not_attempted', 'not_attempted']);
  assert.ok(reviewCodes(s, () => ordinaryIds).includes('SUBSEQUENT_SEARCH_REQUIRED'));

  for (const [index, number] of numbers.entries()) {
    for (const expected of [number + ' 변경', number]) {
      const step = followups(s)[index].next_step;
      assert.equal(step.tool, 'search_local_tax_interpretations');
      assert.deepEqual(step.arguments, { query: expected, type: 'all', page: 1, limit: 10 });
      s = await search(f, s, step);
    }
    assert.equal(followups(s)[index].status, 'completed_no_candidate');
    if (index === 0) assert.equal(followups(s)[1].status, 'not_attempted');
  }
  const [a, b] = followups(s);
  assert.equal(new Set([...ordinaryIds, ...a.attempt_ids, ...b.attempt_ids]).size, 6);
  assert.ok(reviewCodes(s, () => a.attempt_ids).includes('SUBSEQUENT_SEARCH_REQUIRED'));
  assert.ok(!reviewCodes(s, e => followups(s).find(o => o.document_key === documentKey(e.identity)).attempt_ids)
    .includes('SUBSEQUENT_SEARCH_REQUIRED'));
});

test('OLTA: an unproved change search stays partial after broadening to the same document number', async t => {
  const number = numbers[0], f = localFixture(t, number + ' 변경');
  let s = await read(f, await f.law(await f.start()), number);
  s = await search(f, s, followups(s)[0].next_step);
  assert.equal(followups(s)[0].next_step.arguments.query, number);
  s = await search(f, s, followups(s)[0].next_step);
  assert.equal(followups(s)[0].status, 'partial');
  assert.equal(followups(s)[0].gap, 'SEARCH_EMPTY_UNPROVED');
  assert.ok(reviewCodes(s, () => followups(s)[0].attempt_ids).includes('SUBSEQUENT_SEARCH_REQUIRED'));
});
