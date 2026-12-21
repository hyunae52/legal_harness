import assert from 'node:assert/strict';
import test from 'node:test';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { sourceReadingGuide } from '../dist/evidence.js';
import { coverageFixture, providerResponse } from './fixtures/authority-provider.mjs';

const setup = (t, provider) => {
  const f = coverageFixture(provider);
  t.after(() => f.service.close());
  return f;
};
const read = (f, state, tool, args) => f.api('research_legal_sources', state,
  { tool, arguments: args, purpose: 'support', issue_ids: ['case'] });
const judgment = {
  ntstDcmId: '123456789012345678', documentNumber: '2025두12345', documentType: '판례',
  issuingAgency: '대법원', authorityLevel: 'court_case', productionDate: '2025-01-01', reasoning: '합성 판결 원문',
};
const ruling = {
  ntstDcmId: '123456789012345679', documentNumber: '서면-2025-합성-1', documentType: '질의회신',
  issuingAgency: '국세청', authorityLevel: 'nts_ruling', productionDate: '2025-01-02', answer: '합성 회신 원문',
};
const detail = document => ({ result: { structuredContent: { document, exactMatch: true } } });

test('NTS split sections retain exact text, flag context without a body and avoid duplicates in full text', () => {
  const context = { preamble: ' 합성 서두 ', issue: '합성 쟁점' };
  const doc = { ...judgment, ...context };
  const read = changes => adaptResearchEvidence('get_tax_document', {}, detail({ ...doc, ...changes }));
  const e = read({});
  assert.equal(e.body_scope, 'body_returned');
  assert.deepEqual(e.passages.map(p => [p.field, p.text, p.start, p.end]),
    ['preamble', 'issue', 'reasoning'].map(k => ['document.' + k, doc[k], 0, doc[k].length]));
  assert.equal(read({ reasoning: undefined }).body_scope, 'partial');
  assert.equal(read({ issue: undefined, reasoning: undefined }).body_scope, 'partial');
  const fullText = Object.values(context).concat(doc.reasoning).join('\n');
  assert.deepEqual(read({ fullText }).passages.map(p => p.text), [fullText]);
  const guide = sourceReadingGuide('get_tax_document', { ...detail(doc).result, content: [] });
  for (const field of Object.keys(context)) {
    assert.ok(guide.source_references.some(r => r.path === '/structuredContent/document/' + field));
  }
});

for (const [name, args, document] of [
  ['search_tax_decisions', { case_number: judgment.documentNumber }, judgment],
  ['search_tax_decisions', { case_number: judgment.documentNumber, type: 'court' }, judgment],
  ['search_tax_interpretations', { document_number: ruling.documentNumber }, ruling],
]) test('NTS exact lookup keeps body: ' + name + ' ' + JSON.stringify(args), async t => {
  const f = setup(t, () => detail(document));
  const direct = await read(f, await f.start(), 'lookup_tax_document', { document_number: document.documentNumber });
  assert.equal(direct.evidence[0].body_scope, 'body_returned');
  const state = await read(f, await f.start(), name, args);
  const attempt = state.attempts.at(-1);
  assert.equal(attempt.search, undefined);
  assert.equal(attempt.search_scope, undefined);
  assert.deepEqual(state.evidence.map(e => e.body_scope), ['body_returned']);
  assert.deepEqual(state.evidence[0].passages, direct.evidence[0].passages);
});

test('MOLEG and NTS can independently supply the same displayed case number', async t => {
  const f = setup(t, name => name === 'search_decisions'
    ? { result: { content: [{ type: 'text', text: '판례 검색 결과 (총 1건, 1페이지)\n[123] 합성판례\n  사건번호: '
        + judgment.documentNumber + '\n  법원: 대법원\n  선고일: 20250101\n' }] } }
    : detail(judgment));
  const found = await read(f, await f.start(), 'search_decisions', { query: '합성', domain: 'precedent' });
  assert.equal(found.ledger.candidates[0].key, 'moleg:precedent:123');
  const state = await read(f, found, 'lookup_tax_document', { document_number: judgment.documentNumber });
  const attempt = state.attempts.at(-1);
  assert.equal(attempt.requirement, undefined);
  assert.equal(state.evidence[0]?.identity.namespace, 'nts');
  assert.equal(state.evidence[0].document_id, judgment.ntstDcmId);
});

test('numbered NTS reads respect native IDs, explicit candidate and duplicate number resolution', async t => {
  const other = { ...judgment, ntstDcmId: '123456789012345680' };
  let selected = other;
  const f = setup(t, (name, args) => args.query
    ? providerResponse(name, args, { total: 2, items: [judgment, other] })
    : detail(selected));
  const found = await read(f, await f.start(), 'search_tax_decisions', { query: '합성', type: 'court' });
  const first = found.ledger.candidates.find(c => c.identity.document_id === judgment.ntstDcmId);
  assert.ok(first);
  const byId = await read(f, found, 'get_tax_document', { ntst_dcm_id: other.ntstDcmId });
  assert.equal(byId.attempts.at(-1).requirement.document_key, 'nts:tax_document:' + other.ntstDcmId);
  const args = { document_number: judgment.documentNumber, context_query: '추가 단서' };
  const byNumber = await read(f, byId, 'lookup_tax_document', args);
  assert.equal(byNumber.evidence.at(-1).document_id, other.ntstDcmId);
  const mismatch = await f.api('research_legal_sources', byNumber, {
    tool: 'lookup_tax_document', arguments: args, candidate_id: first.candidate_id, purpose: 'support', issue_ids: ['case'],
  });
  assert.equal(mismatch.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  selected = { ...judgment, ntstDcmId: '123456789012345681' };
  const unknown = await read(f, mismatch, 'lookup_tax_document', args);
  assert.equal(unknown.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
});
