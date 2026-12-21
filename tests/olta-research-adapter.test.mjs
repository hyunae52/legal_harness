import assert from 'node:assert/strict';
import test from 'node:test';
import { candidateBody, nextCandidateStep } from '../dist/researchCoverage.js';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { documentKey } from '../dist/researchIdentity.js';
import { observeSearch } from '../dist/researchSearch.js';
import { searchFamily } from '../dist/researchSearchScope.js';
import { coverageActor, coverageFixture } from './fixtures/authority-provider.mjs';

const interpretations = 'search_local_tax_interpretations';
const decisions = 'search_local_tax_decisions';
const lookup = 'lookup_local_tax_document';
const interpretation = { kind: 'interpretation', documentType: '행정안전부 유권해석',
  documentId: '60098758', documentNumber: '부동산세제과-1173', registrationDate: '2026-04-06' };
const court = { kind: 'court', documentType: '법원 판례', documentId: '20002922',
  relationshipNum: '60099210', documentNumber: '2025두123', registrationDate: '2026-07-16' };
const courtUrl = (id, relationship) => `https://www.olta.re.kr/explainInfo/detailView/decisionDtlView.do?num=${id}&relationshipNum=${relationship}`;
const list = items => ({ result: { structuredContent: { items, total: items.length, page: 1, limit: 10 } } });
const detail = document => ({ result: { structuredContent: { document } } });
const candidateFor = hit => ({ ...hit, candidate_id: 'candidate-1', issue_ids: ['case'], discovery_role: 'primary', state: 'triage_pending' });

test('OLTA search keeps the native tuple and separates the registration date from authority dates', () => {
  const local = observeSearch(interpretations, { query: 'fixture' }, list([interpretation]));
  assert.equal(local.status, 'complete');
  assert.equal(local.hits[0].identity.document_id, interpretation.documentId);
  assert.equal(local.hits[0].identity.document_number, interpretation.documentNumber);
  assert.equal(local.hits[0].identity.date, null);
  assert.equal(local.hits[0].identity.olta.registration_date, interpretation.registrationDate);
  assert.equal(local.hits[0].identity.kind, 'administrative_interpretation');

  const docs = [court, { ...court, relationshipNum: '60099211' },
    { ...court, relationshipNum: undefined, kind: 'constitutional', documentType: '헌법재판소 결정례' }];
  const mixed = observeSearch(decisions, { query: 'fixture' }, list(docs));
  assert.equal(mixed.family, 'mixed');
  assert.equal(mixed.status, 'complete');
  assert.equal(new Set(mixed.hits.map(hit => hit.key)).size, 3);
  assert.deepEqual(mixed.hits.map(hit => hit.identity.kind), ['unknown', 'unknown', 'constitutional_court']);
  assert.equal(searchFamily(decisions, { query: 'fixture', type: 'audit' }), 'adjudication');
  assert.equal(searchFamily(decisions, { case_number: 'fixture' }), 'unknown');
  assert.deepEqual(nextCandidateStep({ candidates: [candidateFor(mixed.hits[0])], effective_evidence: [] }).arguments,
    { document_id: court.documentId, kind: 'court', relationship_num: court.relationshipNum });
  const missing = observeSearch(decisions, { query: 'fixture', type: 'court' }, list([{ ...court, relationshipNum: undefined }]));
  assert.equal(documentKey(missing.hits[0].identity), null);
  assert.equal(nextCandidateStep({ candidates: [candidateFor(missing.hits[0])], effective_evidence: [] }), null);
});

test('OLTA exact reads keep preamble and body with exact offsets and preserve partial scopes', () => {
  const document = { ...interpretation, preamble: '  원문 전제  ', body: '본문과 예외' };
  for (const [tool, args] of [[lookup, {}], [interpretations, { document_number: interpretation.documentNumber }]]) {
    const e = adaptResearchEvidence(tool, args, detail(document));
    assert.equal(e.document_id, interpretation.documentId);
    assert.equal(e.identity.date, null);
    assert.equal(e.identity.olta.registration_date, interpretation.registrationDate);
    assert.equal(e.document_version, 'olta:snapshot:' + e.response_hash);
    assert.equal(e.units[0].document_version, e.document_version);
    assert.equal(e.body_scope, 'body_returned');
    assert.deepEqual(e.passages.map(p => [p.field, p.text, p.start, p.end]),
      [['document.preamble', document.preamble, 0, document.preamble.length], ['document.body', document.body, 0, document.body.length]]);
  }
  assert.equal(adaptResearchEvidence(lookup, { detail: 'compact' }, detail(document)).body_scope, 'partial');
  assert.equal(adaptResearchEvidence(lookup, {}, detail({ ...document, body: undefined })).body_scope, 'partial');
});

test('OLTA snapshots identify one complete undated response without replacing observed dates', () => {
  const read = (changes, args = {}) => adaptResearchEvidence(lookup, args, detail({
    ...interpretation, registrationDate: undefined, body: '확인한 본문', ...changes,
  }));
  const original = read({});
  assert.equal(original.identity.date, null);
  assert.equal(original.identity.olta.registration_date, null);
  assert.match(original.document_version, /^olta:snapshot:[a-f0-9]{64}$/);
  assert.equal(read({}).document_version, original.document_version);
  assert.notEqual(read({ body: '수정된 본문' }).document_version, original.document_version);
  for (const date of ['productionDate', 'decisionDate']) {
    const dated = read({ [date]: '2026-04-01' });
    assert.equal(dated.document_version, '2026-04-01');
    assert.equal(dated.identity.date, '2026-04-01');
  }
  for (const incomplete of [read({ documentId: undefined }), read({ bodyUnavailable: true }),
    read({ body: undefined, preamble: '원문 서두' }), read({}, { detail: 'compact' }),
    read({ ...court, relationshipNum: undefined }),
    read({ ...court, sourceUrl: courtUrl(court.documentId, '60099211') })]) {
    assert.equal(incomplete.document_version, 'unknown');
  }
  const nts = adaptResearchEvidence('get_tax_document', {}, detail({ ntstDcmId: '99', answer: '국세 회신' }));
  assert.equal(nts.document_version, 'unknown');
});

test('OLTA court source reads bind missing display numbers only to the matching native candidate', async t => {
  let relationship = court.relationshipNum, returnedNumber;
  const f = coverageFixture((name) => name === decisions ? list([court]) : detail({
    kind: court.kind, documentType: court.documentType, documentId: court.documentId,
    documentNumber: returnedNumber, sourceUrl: courtUrl(court.documentId, relationship),
    preamble: '사건의 전제', body: '판결문 본문',
  }));
  t.after(() => f.service.close());
  let s = await f.start();
  s = await f.api('research_legal_sources', s, { tool: decisions, arguments: { query: 'fixture', type: 'court' },
    purpose: 'context', issue_ids: ['case'] });
  const candidate = s.coverage.candidates[0];
  const params = { tool: lookup, arguments: { document_id: court.documentId, kind: court.kind, relationship_num: court.relationshipNum },
    purpose: 'support', issue_ids: ['case'] };
  relationship = '60099211';
  const wrongCase = await f.api('research_legal_sources', s, { ...params, candidate_id: candidate.candidate_id });
  assert.equal(wrongCase.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.equal(wrongCase.evidence.length, 0);
  relationship = court.relationshipNum;
  returnedNumber = '2025두999';
  const wrongNumber = await f.api('research_legal_sources', s, { ...params, candidate_id: candidate.candidate_id });
  assert.equal(wrongNumber.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.equal(wrongNumber.evidence.length, 0);
  returnedNumber = undefined;
  const match = await f.api('research_legal_sources', s, params);
  assert.equal(match.evidence.length, 1);
  const e = match.evidence[0];
  assert.equal(e.identity.kind, 'unknown');
  assert.equal(e.identity.document_number, court.documentNumber);
  assert.equal(e.identity.olta.relationship_num, court.relationshipNum);
  assert.ok(e.identity.observations.some(o => o.field === 'documentNumber' && o.location === 'search_candidate.documentNumber'));
  assert.ok(e.identity.observations.some(o => o.field === 'relationshipNum' && o.location === 'document.sourceUrl'));
  assert.deepEqual(candidateBody(candidate, match.evidence), [e]);
  assert.equal(match.manifests[0].document_key, candidate.key);
  assert.equal((await f.service.run('get_legal_research', coverageActor, { research_id: s.research_id })).evidence.length, 1);
});

test('OLTA exact reads do not guess among duplicate displayed numbers or accept conflicting inputs', async t => {
  const second = { ...interpretation, documentId: '60099000', kind: 'moleg', documentType: '법제처 유권해석' };
  const f = coverageFixture(name => name === interpretations ? list([interpretation, second])
    : { result: { structuredContent: { exactMatch: true, document: { ...interpretation, answer: '합성 회신' } } } });
  t.after(() => f.service.close());
  const initial = await f.start();
  const request = { tool: lookup, purpose: 'support', issue_ids: ['case'] };
  const conflicting = await f.api('research_legal_sources', initial, { ...request, arguments: {
    document_id: interpretation.documentId, kind: interpretation.kind, document_number: '다른부서-1173',
  } });
  assert.equal(conflicting.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.equal(conflicting.evidence.length, 0);
  const searched = await f.api('research_legal_sources', initial, { ...request, tool: interpretations, arguments: { query: 'fixture' } });
  assert.equal(searched.coverage.candidates.length, 2);
  const ambiguous = await f.api('research_legal_sources', searched, { ...request, arguments: { document_number: interpretation.documentNumber } });
  assert.equal(ambiguous.job.error_code, 'CANDIDATE_DOCUMENT_AMBIGUOUS');
  assert.equal(f.calls.filter(call => call.name === lookup).length, 1);
  for (const document_number of ['부동산세제과-1173호', '부동산세제과-1173(2025.04.06.)호', '행정안전부 유권해석 부동산세제과-1173']) {
    const alias = await f.api('research_legal_sources', searched, { ...request, arguments: { document_number } });
    assert.equal(alias.job.error_code ?? alias.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_AMBIGUOUS');
    assert.equal(alias.evidence.length, 0);
  }
  const exact = await f.api('research_legal_sources', searched, { ...request, arguments: {
    document_id: interpretation.documentId, kind: interpretation.kind,
  } });
  assert.equal(exact.evidence[0].identity.document_id, interpretation.documentId);
});

test('OLTA checks the native key even if the provider resolves an alias to a unique displayed number', async t => {
  const f = coverageFixture(name => name === interpretations ? list([interpretation])
    : { result: { structuredContent: { exactMatch: true, document: { ...interpretation, documentId: '60099000', answer: '합성 회신' } } } });
  t.after(() => f.service.close());
  const request = { purpose: 'support', issue_ids: ['case'] };
  const searched = await f.api('research_legal_sources', await f.start(), { ...request, tool: interpretations, arguments: { query: 'fixture' } });
  const alias = await f.api('research_legal_sources', searched, { ...request, tool: lookup,
    arguments: { document_number: '부동산세제과-1173호' } });
  assert.equal(alias.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.equal(alias.evidence.length, 0);
});
