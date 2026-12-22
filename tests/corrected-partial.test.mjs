import assert from 'node:assert/strict';
import test from 'node:test';
import { incompleteSourceUnits } from '../dist/researchBodyPolicy.js';
import { researchCoverage } from '../dist/researchCoverage.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

const both = ['case', 'extra'];
function setup(t) {
  const doc = { ntstDcmId: '123456789012345679', documentNumber: '서면-2025-법규-0003', documentType: '질의회신',
    authorityLevel: 'nts_ruling', issuingAgency: '국세청', productionDate: '2025-01-02', answer: '합성 반대 논지.' };
  const f = coverageFixture((name, args) => {
    if (name === 'search_tax_interpretations') return providerResponse(name, args, { total: 1, items: [{ ...doc }] });
    if (name === 'get_tax_document') return { result: { structuredContent: { document: { ...doc } } } };
    return providerResponse(name, args);
  });
  t.after(() => f.service.close());
  const read = (s, detail, issue_ids = ['case'], purpose = 'counter') => f.api('research_legal_sources', s, {
    issue_ids, purpose, tool: 'get_tax_document', arguments: { ntst_dcm_id: doc.ntstDcmId,
      detail, include_full_text: detail === 'full', body_limit: 200000 },
  });
  const confirm = (s, issue_ids = ['case']) => {
    const step = s.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'neutral' && o.issue_id === issue_ids[0]).next_step;
    return f.api('research_legal_sources', s, { tool: step.tool, arguments: step.arguments, issue_ids, purpose: 'context' });
  };
  return { ...f, read, confirm, doc };
}

function pending(s, partial) {
  const replay = researchCoverage(s.plan, s.revision, s.evidence, s.attempts);
  return replay.effective_evidence.find(e => e.evidence_id === partial.evidence_id)?.issue_ids ?? [];
}

test('a confirmed date correction and a fresh counter body close the old compact gap without erasing receipts', async t => {
  const f = setup(t);
  let s = await f.read(await f.law(await f.start()), 'compact');
  const old = s.evidence.at(-1);
  assert.equal(old.body_scope, 'partial');
  f.doc.productionDate = '2025-06-02';
  s = await f.confirm(s);
  assert.deepEqual(pending(s, old), ['case']);
  s = await f.finish(await f.read(s, 'full'));
  assert.deepEqual(s.evidence.find(e => e.evidence_id === old.evidence_id), old);
  assert.deepEqual(pending(s, old), []);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  const input = coverageReview(s), analysis = input.analysis[0];
  const fresh = s.evidence.findLast(e => e.tool === 'get_tax_document');
  const review = () => f.service.run('review_legal_reasoning', coverageActor, input);
  assert.ok((await review()).findings.some(x => x.code === 'COUNTER_NOT_ADDRESSED' && x.detail === fresh.evidence_id));
  analysis.counter_evidence = [{ evidence_id: fresh.evidence_id, disposition: 'irrelevant', reason: '정정본 대조' }];
  analysis.legal_basis.authorities = [{ evidence_id: fresh.evidence_id, kind: 'administrative_interpretation',
    disposition: 'distinguished', law_version_relation: 'same_rule', reason: '정정 자료 구별',
    statute_evidence_ids: [analysis.legal_basis.statutes[0].citation.evidence_id],
    subsequent_review: { status: 'addressed', reason: '후속 검색 수행', citations: [],
      search_attempt_ids: s.coverage.obligations.filter(o => o.purpose === 'subsequent').flatMap(o => o.attempt_ids) } }];
  assert.equal((await review()).status, 'structurally_complete');
});

test('a different date, a pre-confirmation read or a context read cannot retire a counter gap', async t => {
  const f = setup(t);
  let s = await f.read(await f.law(await f.start()), 'compact');
  const old = s.evidence.at(-1);
  f.doc.productionDate = '2025-06-02';
  s = await f.read(s, 'full');
  assert.deepEqual(pending(s, old), ['case']);
  s = await f.confirm(s);
  assert.deepEqual(pending(s, old), ['case']);
  s = await f.read(s, 'full', ['case'], 'context');
  assert.deepEqual(pending(s, old), ['case']);
  assert.equal(incompleteSourceUnits(researchCoverage(s.plan, s.revision, s.evidence, s.attempts).effective_evidence).length, 1);
});

test('the automatic context read of a corrected date retires a support partial', async t => {
  const f = setup(t);
  let s = await f.read(await f.law(await f.start()), 'compact', ['case'], 'support');
  const old = s.evidence.at(-1);
  assert.equal(old.body_scope, 'partial');
  f.doc.productionDate = '2025-06-02';
  s = await f.confirm(s);
  assert.deepEqual(pending(s, old), ['case']);
  s = await f.finish(s);
  assert.equal(s.attempts.findLast(a => a.tool === 'get_tax_document').purpose, 'context');
  assert.deepEqual(s.evidence.find(e => e.evidence_id === old.evidence_id), old);
  assert.deepEqual(pending(s, old), []);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
});

test('both the corrected listing and the later body must cover each affected issue separately', async t => {
  const f = setup(t);
  const plan = coveragePlan();
  plan.issues.push({ ...plan.issues[0], id: 'extra', question: '둘째 쟁점' });
  let s = await f.api('research_legal_sources', await f.start(plan), { issue_ids: both, purpose: 'timing',
    tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' } });
  s = await f.read(s, 'compact', both);
  const old = s.evidence.at(-1);
  f.doc.productionDate = '2025-06-02';
  s = await f.read(await f.confirm(s), 'full', both);
  assert.deepEqual(pending(s, old), ['extra']);
  s = await f.confirm(s, ['extra']);
  assert.deepEqual(pending(s, old), ['extra']);
  s = await f.read(s, 'full', ['extra']);
  assert.deepEqual(pending(s, old), []);
});

for (const difference of [{ issuingAgency: '기획재정부' }, { documentNumber: '서면-2025-별개-0001' }]) {
  test('a changed ' + Object.keys(difference)[0] + ' cannot be treated as a date correction', async t => {
    const f = setup(t);
    let s = await f.read(await f.law(await f.start()), 'compact');
    const old = s.evidence.at(-1);
    Object.assign(f.doc, difference, { productionDate: '2025-06-02' });
    s = await f.read(await f.confirm(s), 'full');
    assert.equal(s.evidence.at(-1).body_scope, 'body_returned');
    assert.deepEqual(pending(s, old), ['case']);
  });
}

test('a listing without an agency cannot bridge conflicting issuers on the two reads', async t => {
  const f = setup(t);
  let s = await f.read(await f.law(await f.start()), 'compact');
  const old = s.evidence.at(-1);
  f.doc.productionDate = '2025-06-02';
  delete f.doc.issuingAgency;
  s = await f.confirm(s);
  assert.equal(s.coverage.candidates.find(c => c.identity.document_id === f.doc.ntstDcmId).identity.agency, null);
  f.doc.issuingAgency = '기획재정부';
  s = await f.read(s, 'full');
  assert.equal(s.evidence.at(-1).body_scope, 'body_returned');
  assert.deepEqual(pending(s, old), ['case']);
});
