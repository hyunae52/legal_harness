import assert from 'node:assert/strict';
import test from 'node:test';
import { coversRefresh, effectiveEvidence } from '../dist/researchBodyPolicy.js';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { candidateBody, researchCoverage } from '../dist/researchCoverage.js';
import { presentResearch } from '../dist/researchPresentation.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

function fixture(t, operation) {
  const f = coverageFixture(operation);
  t.after(() => f.service.close());
  const read = (s, tool, args, overrides = {}) => f.api('research_legal_sources', s,
    { tool, arguments: args, issue_ids: ['case'], purpose: 'context', ...overrides });
  return { ...f, read };
}
const both = ['case', 'extra'];
function twoIssues() {
  const plan = coveragePlan();
  plan.issues.push({ ...plan.issues[0], id: 'extra', question: '두 번째 합성 쟁점' });
  return plan;
}
const law = { lawId: '100', jo: '제1조' };
const resolved = (s, failed) => s.coverage.resolved_attempts.filter(a => a.attempt_id === failed.attempt_id)
  .map(a => a.resolved_by_attempt_id);

test('after exhaustion, both issues of a grouped search can be retried separately under a different non-counter purpose', async t => {
  let first = true;
  const f = fixture(t, (tool, args) => {
    if (tool === 'search_law' && first) { first = false; throw new Error('synthetic failure'); }
    return providerResponse(tool, args);
  });
  let s = await f.read(await f.start(twoIssues()), 'get_law_text', law, { issue_ids: both });
  const amendment = () => s.coverage.obligations.find(o => o.family === 'statute');
  const { tool, arguments: args } = amendment().next_step;
  s = await f.read(s, tool, args, { purpose: 'timing', issue_ids: both });
  const failed = s.attempts.at(-1);
  assert.ok(amendment().retry_exhausted);
  assert.equal(amendment().next_step, null);
  assert.deepEqual(failed.required_obligation_ids, [s.coverage.obligations.find(o => o.issue_id === 'extra' && o.family === 'statute').obligation_id]);
  const summary = JSON.stringify(presentResearch('research_legal_sources', {}, s));
  assert.ok(Buffer.byteLength(summary) <= 30_000);
  assert.doesNotMatch(summary, /required_obligation_ids/);
  s = await f.read(s, tool, { ...args, display: 10 });
  assert.equal(s.attempts.at(-1).search_scope, 'exploratory');
  s = await f.read(s, tool, args, { issue_ids: ['extra'] });
  const other = s.attempts.at(-1);
  assert.equal(other.search_scope, 'required');
  assert.equal(other.obligation_purpose, 'amendment');
  assert.deepEqual(s.coverage.incomplete_attempts.map(a => a.issue_ids), [['case']]);
  s = await f.read(s, tool, args);
  assert.equal(s.attempts.at(-1).search_scope, 'required');
  assert.deepEqual(s.coverage.incomplete_attempts, []);
  assert.deepEqual(new Set(resolved(s, failed)), new Set([other.attempt_id, s.attempts.at(-1).attempt_id]));
  assert.deepEqual(failed.issue_ids, both);

  // Rebuilding from attempts should not retain original IDs as detached aliases.
  const rebuilt = researchCoverage(coveragePlan(), s.revision + 1, [], s.attempts);
  assert.deepEqual(rebuilt.candidates[0].issue_ids, ['case']);
  assert.equal(rebuilt.candidates[0].unmapped_issue_ids, undefined);
});

test('an unproved empty result still admits the original narrow query while the next step is broad', async t => {
  let first = true;
  const f = fixture(t, (tool, args) => {
    if (tool === 'search_decisions' && first) {
      first = false;
      return { result: { isError: true, content: [{ type: 'text', text: '[NOT_FOUND] fixture' }] } };
    }
    return providerResponse(tool, args);
  });
  let s = await f.law(await f.start());
  const { tool, arguments: args, obligation_id } = s.retrieval_progress.next_step;
  s = await f.read(s, tool, args, { purpose: 'timing' });
  const failed = s.attempts.at(-1);
  assert.equal(failed.error_code, 'SEARCH_EMPTY_UNPROVED');
  const broad = s.coverage.obligations.find(o => o.obligation_id === obligation_id).next_step.arguments;
  assert.notEqual(broad.query, args.query);
  s = await f.read(s, tool, args);
  const retry = s.attempts.at(-1);
  assert.equal(retry.search_scope, 'required');
  assert.equal(retry.obligation_purpose, 'neutral');
  assert.deepEqual(resolved(s, failed), [retry.attempt_id]);
  s = await f.finish(s);
  assert.equal((await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s))).status, 'structurally_complete');
  s = await f.law(await f.api('update_legal_research', s, { plan: coveragePlan() }));
  s = await f.read(s, tool, broad);
  assert.equal(s.attempts.at(-1).search_scope, 'exploratory', 'a previous revision cannot register a new retry');
});

test('a later failure needs a later success, including after a previous successful retry', async t => {
  let fail = false;
  const f = fixture(t, (tool, args) => {
    if (fail) throw new Error('synthetic failure');
    return providerResponse(tool, args);
  });
  let s = await f.law(await f.start());
  for (let i = 0; i < 2; i++) {
    fail = true;
    s = await f.law(s);
    const failed = s.attempts.at(-1);
    assert.deepEqual(resolved(s, failed), []);
    assert.deepEqual(s.coverage.incomplete_attempts.map(a => a.attempt_id), [failed.attempt_id]);
    fail = false;
    s = await f.law(s);
    assert.deepEqual(resolved(s, failed), [s.attempts.at(-1).attempt_id]);
  }
});

test('unclassified OLTA court retries resolve by native document without claiming an authority tier', async t => {
  const court = { kind: 'court', documentType: '법원 판례', documentId: '20002922', relationshipNum: '60099210',
    documentNumber: '2025두123', registrationDate: '2026-07-16' };
  let first = true;
  const f = fixture(t, tool => {
    if (tool === 'search_local_tax_decisions')
      return { result: { structuredContent: { items: [court], total: 1, page: 1, limit: 10 } } };
    if (first) { first = false; throw new Error('synthetic failure'); }
    return { result: { structuredContent: { document: { ...court, documentNumber: undefined, body: '판결 본문' } } } };
  });
  let s = await f.read(await f.start(), 'search_local_tax_decisions', { query: '합성', type: 'court' });
  const candidate = s.coverage.candidates[0];
  const args = { document_id: court.documentId, kind: court.kind, relationship_num: court.relationshipNum };
  const read = state => f.read(state, 'lookup_local_tax_document', args, { candidate_id: candidate.candidate_id });
  s = await read(s);
  const failed = s.attempts.at(-1);
  s = await read(s);
  assert.equal(s.evidence[0].identity.status, 'unknown');
  assert.deepEqual(candidateBody(candidate, s.evidence), s.evidence);
  assert.deepEqual(resolved(s, failed), [s.attempts.at(-1).attempt_id]);
  const [body] = s.evidence;
  for (const change of [{ status: 'conflict' }, { document_number: '다른 번호' },
    { olta: { ...body.identity.olta, relationship_num: '60099211' } }]) {
    const wrong = [{ ...body, identity: { ...body.identity, ...change } }];
    assert.deepEqual(candidateBody(candidate, wrong), []);
    assert.equal(researchCoverage(s.plan, s.revision, wrong, s.attempts).incomplete_attempts.length, 1);
  }
});

test('a court retry compares calendar days and keeps the original version labels', async t => {
  let first = true, date = '2025. 3. 2.';
  const f = fixture(t, tool => {
    if (tool === 'search_decisions') return { result: { content: [{ type: 'text', text:
      '판례 검색 결과 (총 1건, 1페이지)\n[123] 합성 판결\n  사건번호: 2025두1\n  법원: 대법원\n  선고일: 20250301' }] } };
    if (first) { first = false; throw new Error('synthetic failure'); }
    return { result: { content: [{ type: 'text', text:
      '기본 정보:\n사건번호: 2025두1\n법원: 대법원\n선고일: ' + date + '\n전문:\n합성 판결.' }] } };
  });
  let s = await f.read(await f.start(), 'search_decisions', { domain: 'precedent', query: '합성' });
  const candidate = s.coverage.candidates[0];
  const read = state => f.read(state, 'get_decision_text', { domain: 'precedent', id: '123', full: true },
    { candidate_id: candidate.candidate_id });
  s = await read(s);
  const failed = s.attempts.at(-1);
  assert.equal(failed.requirement.document_version, '20250301');
  s = await read(s);
  assert.deepEqual(candidateBody(candidate, s.evidence), []);
  assert.deepEqual(resolved(s, failed), []);
  date = '2025. 3. 1.';
  s = await read(s);
  assert.equal(s.evidence.at(-1).document_version, date);
  assert.deepEqual(candidateBody(candidate, s.evidence), [s.evidence.at(-1)]);
  assert.deepEqual(resolved(s, failed), [s.attempts.at(-1).attempt_id]);
});

function cutFirstLaw(t) {
  let cut = true;
  return fixture(t, (tool, args) => {
    const response = providerResponse(tool, args);
    if (tool === 'get_law_text' && cut) {
      cut = false;
      response.result.content[0].text += '\n응답 크기 제한';
    }
    return response;
  });
}

test('reusing the complete body on a second issue cannot revive a retired gap on the first', async t => {
  const f = cutFirstLaw(t);
  let s = await f.law(await f.law(await f.start(twoIssues())));
  const [partial, full] = s.evidence;
  assert.equal(partial.body_scope, 'partial');
  assert.deepEqual(effectiveEvidence(s.evidence), [full]);
  s = await f.api('reuse_legal_evidence', s, { issue_ids: ['extra'], evidence_ids: [full.evidence_id] });
  assert.deepEqual(s.evidence[1].issue_ids, both);
  assert.equal(s.retrieval_progress.source_gap_count, 0);
  assert.deepEqual(effectiveEvidence(s.evidence), [s.evidence[1]]);

  const grouped = { ...partial, issue_ids: both };
  assert.deepEqual(effectiveEvidence([grouped, full])[0].issue_ids, ['extra']);
  assert.deepEqual(grouped.issue_ids, both);
  assert.deepEqual(effectiveEvidence([full, partial]), [full, partial]);
});

test('a context read cannot hide counter evidence from the review', async t => {
  const f = cutFirstLaw(t);
  let s = await f.read(await f.start(), 'get_law_text', law, { purpose: 'counter' });
  const partial = s.evidence[0];
  s = await f.finish(await f.read(s, 'get_law_text', law));
  const review = async () => f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
  const r = await review();
  assert.equal(r.status, 'blocked');
  assert.ok(r.findings.some(x => x.code === 'COUNTER_NOT_ADDRESSED' && x.detail === partial.evidence_id));
  s = await f.read(s, 'get_law_text', law, { purpose: 'counter' });
  assert.ok(!effectiveEvidence(s.evidence).some(e => e.evidence_id === partial.evidence_id));
  assert.ok((await review()).findings.some(x => x.code === 'COUNTER_NOT_ADDRESSED' && x.detail === s.evidence.at(-1).evidence_id));
});

test('an undated OLTA snapshot retires only its matching native gap and supplies the follow-up number', async t => {
  const base = { kind: 'interpretation', documentType: '행정안전부 유권해석', documentId: '60098758', preamble: '원문 전제' };
  const number = '부동산세제과-1173';
  const f = fixture(t, (tool, args) => tool === 'lookup_local_tax_document'
    ? { result: { structuredContent: { document: args.detail === 'compact' ? base : { ...base, documentNumber: number, body: '본문과 예외' } } } }
    : providerResponse(tool, args));
  const args = { document_id: base.documentId, kind: base.kind };
  let s = await f.law(await f.start());
  s = await f.read(s, 'lookup_local_tax_document', { ...args, detail: 'compact' });
  const partial = s.evidence.at(-1);
  assert.equal(partial.document_version, 'unknown');
  assert.ok(s.coverage.preparation_gaps.some(g => g.code === 'SUBSEQUENT_IDENTITY_PENDING'));
  s = await f.read(s, 'lookup_local_tax_document', args);
  const full = s.evidence.at(-1);
  assert.match(full.document_version, /^olta:snapshot:/);
  assert.deepEqual(effectiveEvidence([partial, full]), [full]);
  assert.ok(!s.coverage.preparation_gaps.some(g => g.code === 'SUBSEQUENT_IDENTITY_PENDING'));
  assert.ok(s.coverage.obligations.some(o => o.purpose === 'subsequent' && o.next_step.arguments.query.includes(number)));
  for (const change of [{ identity: { ...full.identity, document_id: '999' } }, { document_version: '2026-01-01' },
    { units: [{ ...full.units[0], document_version: '2026-01-01' }] }, { units: [{ ...full.units[0], role: 'other' }] }]) {
    assert.equal(effectiveEvidence([partial, { ...full, ...change }]).length, 2);
  }
});

test('a grouped MST failure remains open only on issues without a later matching read', async t => {
  let fail = true;
  const f = fixture(t, (tool, args) => {
    if (tool === 'get_law_text' && args.mst && fail) { fail = false; throw new Error('synthetic failure'); }
    return providerResponse(tool, args);
  });
  let s = await f.read(await f.start(twoIssues()), 'get_law_text', law, { issue_ids: both });
  const step = s.coverage.obligations.find(o => o.family === 'statute').next_step;
  s = await f.read(s, step.tool, step.arguments, { issue_ids: both, purpose: 'timing' });
  const { candidate_id, statute } = s.coverage.candidates[0];
  const read = (state, issue_ids) => f.read(state, 'get_law_text', { mst: statute.mst, jo: law.jo }, { candidate_id, issue_ids });
  s = await read(s, both);
  const failed = s.attempts.at(-1);
  s = await read(s, ['case']);
  const first = s.attempts.at(-1);
  assert.deepEqual(s.coverage.incomplete_attempts.map(a => a.issue_ids), [['extra']]);
  assert.deepEqual(resolved(s, failed), []);
  s = await read(s, ['extra']);
  assert.deepEqual(s.coverage.incomplete_attempts, []);
  assert.deepEqual(resolved(s, failed), [first.attempt_id, s.attempts.at(-1).attempt_id]);
  assert.deepEqual(s.attempts.find(a => a.attempt_id === failed.attempt_id).issue_ids, both);
});

test('a matching lawId read covers an unnumbered refresh without crossing into an MST or addenda', () => {
  const result = { content: [{ type: 'text', text: '법령명: 합성령\n시행일: 20200101\n\n합성 기준을 시행한다.' }] };
  const receipt = (tool, args, response) => ({ ...adaptResearchEvidence(tool, args, response), tool, revision: 1, issue_ids: ['case'] });
  const refresh = receipt('check_legal_sources', { law_id: '100' }, { source_access: 'available', current_result: result });
  const original = receipt('get_law_text', { lawId: '100' }, { result });
  const mst = receipt('get_law_text', { mst: '100' }, { result });
  const covered = e => coversRefresh([e], 'case', refresh, undefined);
  assert.equal(covered(original), true);
  assert.equal(covered(mst), false);
  assert.equal(covered({ ...original, statute_lookup: { ...original.statute_lookup, addenda: true } }), false);
});
