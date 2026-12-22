import assert from 'node:assert/strict';
import test from 'node:test';
import { researchCoverage, candidateBody, addCandidates, promoteCandidate } from '../dist/researchCoverage.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

const id = '110000000000000009';
const key = 'nts:tax_document:' + id;
const ruling = { ntstDcmId: id, documentType: '질의회신', authorityLevel: 'nts_ruling', issuingAgency: '국세청',
  documentNumber: '서면-2025-합성-9', productionDate: '20250102' };
const other = { ...ruling, documentType: '판례', authorityLevel: 'court_case', issuingAgency: '대법원' };
const details = s => s.evidence.filter(e => e.tool === 'get_tax_document');
const candidate = coverage => coverage.candidates.find(c => c.key === key);
const work = s => s.review_worklist.find(r => r.candidate_id === candidate(s.coverage).candidate_id);

function setup(t) {
  const source = { list: ruling, detail: { ...ruling, productionDate: '2025-01-02', answer: '최초 합성 회신' } };
  const f = coverageFixture((name, args) => {
    if (name === 'get_tax_document') return { result: { structuredContent: { document: source.detail } } };
    if (name === 'search_tax_interpretations' && args.query === '요건')
      return providerResponse(name, args, source.page ?? { total: 1, items: [source.list] });
    if (name === 'search_tax_interpretations' && args.query === '별도 탐색')
      return providerResponse(name, args, { total: 1, items: [{ ...other, productionDate: '2026-01-01' }] });
    return providerResponse(name, args);
  });
  t.after(() => f.service.close());
  const read = (s, tool, args, issue_ids = ['case']) => f.api('research_legal_sources', s, { issue_ids, purpose: 'context', tool, arguments: args });
  const repeat = (s, issues) => read(s, 'search_tax_interpretations', f.calls.find(c =>
    c.name === 'search_tax_interpretations' && c.args.query === '요건').args, issues);
  const explore = s => read(s, 'search_tax_interpretations', { query: '별도 탐색', type: 'all', page: 1, limit: 20 });
  const complete = async s => {
    for (let n = 0; n < 8 && s.retrieval_progress.next_step; n++) s = await f.run(s);
    assert.equal(s.retrieval_progress.state, 'ready_for_analysis', JSON.stringify(s.retrieval_progress));
    return s;
  };
  const review = (s, ...sources) => {
    const input = coverageReview(s), a = input.analysis[0];
    a.claims[0].citations = sources.map(e => ({ evidence_id: e.evidence_id, passage_id: e.passages[0].passage_id,
      quote: e.passages[0].text, relation: 'direct', reason: '합성 근거' }));
    a.legal_basis.authorities = sources.map(e => ({ evidence_id: e.evidence_id, kind: e.identity.kind, disposition: 'applied',
      statute_evidence_ids: [a.legal_basis.statutes[0].citation.evidence_id], law_version_relation: 'same_rule', reason: '합성 검토',
      subsequent_review: { status: 'addressed', reason: '후속 검토', citations: [],
        search_attempt_ids: s.coverage.obligations.filter(o => o.purpose === 'subsequent' && o.document_key === key).flatMap(o => o.attempt_ids) } }));
    return f.service.run('review_legal_reasoning', coverageActor, input);
  };
  return { ...f, read, repeat, explore, complete, review, source };
}

// A replay rebuilds the ledger without relying on any in-memory candidate mutation.
function checkCurrent(s, receipt) {
  const replay = researchCoverage(s.plan, s.revision, s.evidence, s.attempts);
  for (const coverage of [s.coverage, replay]) {
    const c = candidate(coverage);
    assert.equal(c.identity.kind, 'administrative_interpretation');
    assert.equal(c.identity.status, 'observed');
    assert.deepEqual(candidateBody(c, s.evidence).map(e => e.evidence_id), [receipt.evidence_id]);
  }
  assert.deepEqual(work(s).evidence_ids, [receipt.evidence_id]);
}

test('a malformed day in a replayed hit cannot replace a validated day or restart retries', async t => {
  const f = setup(t);
  const s = await f.complete(await f.law(await f.start()));
  const original = candidate(s.ledger);
  const retry = structuredClone(s.attempts.find(a => a.attempt_id === original.identity_since));
  retry.attempt_id = 'malformed';
  // The adapter normally drops an invalid day. Exercise the ledger boundary directly.
  retry.search.hits[0].identity.date = '2025-02-30';
  const current = candidate(addCandidates(s.ledger, retry));
  assert.deepEqual(current.identity, original.identity);
  assert.equal(current.identity_since, original.identity_since);
  assert.deepEqual(current.discovered_in, [...original.discovered_in, retry.attempt_id]);
  assert.deepEqual(candidateBody(current, s.evidence), details(s));
});

test('a hit outside the discovery ledger cannot change identity or claim an issue', async t => {
  const f = setup(t);
  const s = await f.complete(await f.law(await f.start()));
  const original = candidate(s.ledger), current = structuredClone(original);
  const stray = structuredClone(s.attempts.find(a => a.attempt_id === original.identity_since));
  stray.attempt_id = 'untracked';
  stray.issue_ids = ['unrelated'];
  stray.search.hits[0].identity.document_number = '다른 번호';
  promoteCandidate(current, 'neutral', stray, 'unrelated');
  assert.deepEqual(current, original);
});

test('equivalent list and detail days survive a repeated required search without another read', async t => {
  const f = setup(t);
  let s = await f.complete(await f.law(await f.start()));
  const [body] = details(s);
  assert.equal(body.document_version, '2025-01-02');
  checkCurrent(s, body);
  f.source.list = { ...ruling, productionDate: '2025-01-02' };
  s = await f.repeat(s);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  assert.equal(f.calls.filter(c => c.name === 'get_tax_document').length, 1);
  checkCurrent(s, body);
  assert.equal((await f.review(s, body)).status, 'structurally_complete');
});

test('a changed required date reopens the same native lookup and only the fresh receipt satisfies it', async t => {
  const f = setup(t);
  let s = await f.complete(await f.law(await f.start()));
  const [old] = details(s);
  const firstQuery = f.calls.find(c => c.name === 'get_tax_document').args;
  f.source.list = { ...ruling, productionDate: '20250602' };
  f.source.detail = { ...ruling, productionDate: '2025-06-02', answer: '정정된 합성 회신' };
  s = await f.repeat(s);
  assert.equal(work(s).status, 'body_required');
  assert.deepEqual(work(s).evidence_ids, []);
  assert.deepEqual(s.retrieval_progress.next_step?.arguments, firstQuery);
  s = await f.complete(s);
  const [preserved, fresh] = details(s);
  assert.equal(preserved.evidence_id, old.evidence_id);
  assert.equal(fresh.document_version, '2025-06-02');
  assert.equal(f.calls.filter(c => c.name === 'get_tax_document').length, 2);
  checkCurrent(s, fresh);
  assert.equal((await f.review(s, fresh)).status, 'structurally_complete');
  const mixed = await f.review(s, fresh, old);
  assert.equal(mixed.status, 'blocked');
  assert.ok(mixed.findings.some(x => x.code === 'AUTHORITY_CANDIDATE_MISMATCH'));
  await assert.rejects(f.api('reuse_legal_evidence', s, { issue_ids: ['case'], evidence_ids: [old.evidence_id] }),
    { code: 'CANDIDATE_DOCUMENT_MISMATCH' });
  const scope = coverageReview(s);
  scope.scope_assessments[0].evidence_ids = [old.evidence_id];
  const scoped = await f.service.run('review_legal_reasoning', coverageActor, scope);
  assert.ok(JSON.stringify(scoped).includes('evidence_candidate_mismatch:' + old.evidence_id));
});

test('a requirement assessment loses its source when the confirmed version changes', async t => {
  const f = setup(t);
  let s = await f.complete(await f.law(await f.start()));
  const [old] = details(s), [p] = old.passages;
  const assessment = { requirement_id: s.requirements[0].requirement_id, status: 'required', reason: '사실 확인 필요',
    basis: { kind: 'source', version: old.document_version, citation: { evidence_id: old.evidence_id,
      passage_id: p.passage_id, quote: p.text, relation: 'direct', reason: '합성 근거' } } };
  const assess = state => f.api('update_legal_research', state, { requirement_assessments: [assessment] });
  s = await assess(s);
  assert.equal(s.requirements[0].status, 'required');
  f.source.list = { ...ruling, productionDate: '20241231' };
  s = await f.repeat(s);
  assert.equal(s.requirements[0].status, 'unresolved');
  await assert.rejects(assess(s), { code: 'REQUIREMENT_EVIDENCE_NOT_CURRENT' });
});

for (const wrong of [other, { ...ruling, issuingAgency: '기획재정부' }]) {
  test('a required 국세청 ruling rejects a detail from ' + wrong.issuingAgency + ' and permits correction', async t => {
    const f = setup(t);
    const correct = f.source.detail;
    f.source.detail = { ...wrong, answer: '다른 기관 원문' };
    let s = await f.law(await f.start());
    for (let n = 0; n < 8 && s.retrieval_progress.next_step; n++) s = await f.run(s);
    assert.notEqual(s.retrieval_progress.state, 'ready_for_analysis');
    const failed = s.attempts.find(a => a.tool === 'get_tax_document');
    assert.equal(failed.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
    assert.deepEqual(details(s), []);
    f.source.detail = correct;
    s = await f.complete(await f.read(s, 'get_tax_document', { ntst_dcm_id: id }));
    const [fresh] = details(s);
    checkCurrent(s, fresh);
    assert.equal((await f.review(s, fresh)).status, 'structurally_complete');
  });
}

test('an exploratory mismatch before or after required adoption does not change the accepted identity', async t => {
  const f = setup(t);
  let s = await f.explore(await f.law(await f.start()));
  assert.equal(s.attempts.at(-1).search_scope, 'exploratory');
  assert.equal(candidate(s.coverage).identity.kind, 'supreme_court');
  s = await f.complete(s);
  const [body] = details(s);
  checkCurrent(s, body);
  s = await f.explore(s);
  assert.equal(s.attempts.at(-1).search_scope, 'exploratory');
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  checkCurrent(s, body);
  assert.equal((await f.review(s, body)).status, 'structurally_complete');
});

test('a manual detail predating the required search cannot stand in for a different authority at the same ID', async t => {
  const f = setup(t);
  const valid = f.source.detail;
  f.source.detail = { ...other, answer: '별개 판결의 합성 본문' };
  let s = await f.read(await f.start(), 'get_tax_document', { ntst_dcm_id: id });
  const [manual] = details(s);
  assert.equal(manual.identity.kind, 'supreme_court');
  f.source.detail = valid;
  s = await f.complete(await f.law(s));
  const fresh = details(s).at(-1);
  assert.notEqual(fresh.evidence_id, manual.evidence_id);
  checkCurrent(s, fresh);
  assert.ok(f.calls.some(c => c.name === 'search_tax_interpretations' && c.args.query === ruling.documentNumber + ' 변경'));
  assert.equal((await f.review(s, fresh)).status, 'structurally_complete');
  assert.equal((await f.review(s, fresh, manual)).status, 'blocked');
});

test('same-day issuer enrichment alone cannot reopen an exhausted detail lookup', async t => {
  const f = setup(t);
  f.source.list = { ntstDcmId: id, documentNumber: ruling.documentNumber, productionDate: ruling.productionDate };
  f.source.detail = { ...f.source.detail, ntstDcmId: '110000000000000010' };
  let s = await f.law(await f.start());
  for (let n = 0; n < 8 && s.retrieval_progress.next_step; n++) s = await f.run(s);
  const failed = s.attempts.find(a => a.tool === 'get_tax_document');
  assert.equal(failed.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  const since = candidate(s.coverage).identity_since;
  assert.equal(candidate(s.coverage).identity.kind, 'unknown');
  assert.equal(candidate(s.coverage).retry_exhausted, true);
  assert.equal(s.retrieval_progress.next_step, null);

  f.source.list = ruling;
  s = await f.repeat(s);
  for (const coverage of [s.coverage, researchCoverage(s.plan, s.revision, s.evidence, s.attempts)]) {
    const c = candidate(coverage);
    assert.equal(c.identity.agency, ruling.issuingAgency);
    assert.equal(c.identity.kind, 'administrative_interpretation');
    assert.equal(c.identity_since, since);
    assert.equal(c.retry_exhausted, true);
    assert.ok(coverage.incomplete_attempts.some(a => a.attempt_id === failed.attempt_id));
  }
  assert.equal(s.retrieval_progress.state, 'source_gaps');
  assert.equal(s.retrieval_progress.next_step, null);
});

test('same-day issuer metadata acquired on a required retry disqualifies an earlier incompatible body', async t => {
  const f = setup(t), corrected = f.source.detail;
  f.source.list = { ntstDcmId: id, documentNumber: ruling.documentNumber, productionDate: ruling.productionDate };
  f.source.detail = { ...other, answer: '잘못 연결된 판결문' };
  let s = await f.complete(await f.law(await f.start()));
  const [old] = details(s);
  assert.equal(old.identity.kind, 'supreme_court');
  f.source.list = ruling;
  f.source.detail = corrected;
  s = await f.repeat(s);
  assert.equal(work(s).status, 'body_required');
  assert.deepEqual(work(s).evidence_ids, []);
  s = await f.complete(s);
  const fresh = details(s).at(-1);
  assert.notEqual(fresh.evidence_id, old.evidence_id);
  checkCurrent(s, fresh);
  assert.equal((await f.review(s, fresh)).status, 'structurally_complete');
  assert.equal((await f.review(s, fresh, old)).status, 'blocked');
});

test('a corrected required listing resolves a prior date mismatch only after the matching body is read again', async t => {
  const f = setup(t);
  f.source.detail = { ...ruling, productionDate: '2025-06-01', answer: '정정된 합성 회신' };
  let s = await f.law(await f.start());
  for (let n = 0; n < 8 && s.retrieval_progress.next_step; n++) s = await f.run(s);
  const failed = s.coverage.incomplete_attempts.find(a => a.error_code === 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.ok(failed);
  assert.equal(details(s).length, 0);
  f.source.list = { ...ruling, productionDate: '20250601' };
  s = await f.repeat(s);
  assert.equal(work(s).status, 'body_required');
  assert.ok(s.coverage.incomplete_attempts.some(a => a.attempt_id === failed.attempt_id));
  s = await f.complete(s);
  const [fresh] = details(s);
  assert.equal(fresh.document_version, '2025-06-01');
  assert.equal(f.calls.filter(c => c.name === 'get_tax_document').length, 2);
  assert.ok(s.attempts.some(a => a.attempt_id === failed.attempt_id && a.status === 'failed'));
  assert.ok(!s.coverage.incomplete_attempts.some(a => a.attempt_id === failed.attempt_id));
  checkCurrent(s, fresh);
  assert.equal((await f.review(s, fresh)).status, 'structurally_complete');
});

const both = ['case', 'extra'];
async function groupedMismatch(f) {
  const plan = coveragePlan();
  plan.issues.push({ ...plan.issues[0], id: 'extra', question: '별도 취득 요건' });
  plan.scope_review.tracks.push({ ...plan.scope_review.tracks[0], id: 'filing', issue_id: 'extra', legal_question: '별도 취득 요건' });
  f.source.detail = { ...ruling, productionDate: '2025-06-01', answer: '정정된 회신' };
  let s = await f.api('research_legal_sources', await f.start(plan), { issue_ids: both, purpose: 'timing',
    tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' } });
  for (let n = 0; n < 8 && s.retrieval_progress.next_step; n++) s = await f.run(s);
  const failed = s.coverage.incomplete_attempts.find(a => a.error_code === 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.deepEqual(failed.issue_ids, both);
  f.source.list = { ...ruling, productionDate: '20250601' };
  return s;
}

for (const first of both) test('separate corrected listings recover a grouped read with ' + first + ' first', async t => {
  const f = setup(t);
  let s = await f.repeat(await groupedMismatch(f), [first]);
  f.source.list = { ...ruling, productionDate: '2025-06-01' };
  s = await f.repeat(s, both.filter(id => id !== first));
  assert.deepEqual(s.coverage.incomplete_attempts[0].issue_ids, both);
  s = await f.complete(s);
  assert.deepEqual(details(s)[0].issue_ids, both);
  assert.deepEqual(researchCoverage(s.plan, s.revision, s.evidence, s.attempts).incomplete_attempts, []);
});

for (const interleaved of [false, true]) test('a grouped read must follow the confirmed last page, with the other correction '
  + (interleaved ? 'between pages' : 'before both pages'), async t => {
  const f = setup(t);
  let s = await groupedMismatch(f);
  const reread = state => f.read(state, 'get_tax_document', { ntst_dcm_id: id }, both);
  const check = (state, missing) => {
    const replay = researchCoverage(state.plan, state.revision, state.evidence, state.attempts);
    for (const coverage of [state.coverage, replay])
      assert.deepEqual(coverage.incomplete_attempts.map(a => a.issue_ids), missing);
  };
  if (!interleaved) {
    s = await f.repeat(s, ['case']);
    f.source.list = { ...ruling, productionDate: null };
    s = await reread(await f.repeat(s, ['extra']));
    check(s, [['extra']]);
  }
  f.source.page = { total: 21, items: Array.from({ length: 20 }, (_, n) => ({ ...f.source.detail, ntstDcmId: n ? String(n) : id })) };
  s = await f.repeat(s, ['extra']);
  if (interleaved) {
    f.source.page = undefined;
    s = await f.repeat(s, ['case']);
  }
  s = await reread(s);
  check(s, [['extra']]);
  const next = s.coverage.obligations.find(o => o.issue_id === 'extra' && o.family === 'administrative' && o.purpose === 'neutral').next_step;
  assert.equal(next.arguments.page, 2);
  f.source.page = { total: 21, items: [{ ...f.source.detail, ntstDcmId: '20' }] };
  s = await f.read(s, next.tool, next.arguments, ['extra']);
  // The completed listing is valid only now, after the earlier body read.
  check(s, [['extra']]);
  s = await reread(s);
  assert.deepEqual(details(s).at(-1).issue_ids, both);
  check(s, []);
});
