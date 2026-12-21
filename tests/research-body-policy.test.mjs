import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { ResearchService } from '../dist/research.js';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { reasoningInput } from './fixtures/reasoning-v2.mjs';
import { SourceVerifier } from '../dist/sourceVerifier.js';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { coversRefresh, effectiveEvidence, incompleteSourceUnits, hasCompleteBody } from '../dist/researchBodyPolicy.js';
import { splitDocument, verifyManifest } from '../dist/researchStorage.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

function fixture(t, partial = () => false) {
  const provider = { listTools: async () => ({}), close: async () => {}, callTool: async (tool, args) => {
    const r = providerResponse(tool, args);
    if (tool === 'get_law_text') {
      const block = r.result.content[0];
      if (!args.jo) block.text += '\n\n제2조(등록)\n등록 사실은 요건이 아니다.';
      else if (args.jo === '부칙') block.text = '법령명: 소득세법\n시행일: 20200101\n부칙 <제1호>\n이 법은 공포일부터 시행한다.';
      else block.text = block.text.replace('제1조', args.jo).replace('합성 취득', '합성 ' + args.jo + ' 취득');
      if (partial(args)) block.text += '\n응답 크기 제한';
    }
    return r;
  } };
  const verifier = new SourceVerifier(() => provider);
  const service = new ResearchService(provider, input => verifier.check(input), { policyVersion: 'body-test', reasoningV2Enabled: true });
  t.after(() => service.close());
  t.after(() => verifier.close());
  const run = (tool, input) => service.run(tool, coverageActor, input);
  const ref = s => ({ research_id: s.research_id, expected_revision: s.revision });
  const start = (plan = coveragePlan()) => run('start_legal_research', { plan });
  const read = (s, article, check = false, event_dates = {}) => run('research_legal_sources', {
    ...ref(s), purpose: check ? 'support' : 'timing', issue_ids: ['case'],
    tool: check ? 'check_legal_sources' : 'get_law_text',
    arguments: check ? { law_id: '100', law_name: '소득세법', article, event_dates } : { lawId: '100', jo: article },
  });
  const finish = async s => {
    for (let n = 0; n < 12 && s.retrieval_progress.next_step; n++)
      s = await run('run_required_legal_research', { ...ref(s), request_id: randomUUID(), max_steps: 4 });
    return s;
  };
  const review = (s, source) => {
    const input = coverageReview(s), a = input.analysis[0];
    if (source) {
      const p = source.passages[0];
      const citation = { evidence_id: source.evidence_id, passage_id: p.passage_id, quote: p.text, relation: 'direct', reason: '합성 적용' };
      a.claims[0].citations = [citation];
      a.legal_basis.statutes.push({ citation, version: source.document_version, date_roles: [], reason: '현행 조문 확인' });
      a.legal_basis.temporal_application.citations.push(citation);
      input.scope_assessments[0].evidence_ids = [source.evidence_id];
    }
    return run('review_legal_reasoning', input);
  };
  return { start, read, finish, review, run, ref };
}

test('a refresh can support the same article but cannot introduce a new one until its investigation completes', async t => {
  const f = fixture(t);
  let state = await f.finish(await f.read(await f.start(), '제1조'));
  state = await f.read(state, '제1조', true);
  const ok = await f.review(state, state.evidence.at(-1));
  assert.equal(ok.status, 'structurally_complete');
  assert.equal(ok.coverage.policy_version, 'body-test');
  state = await f.read(state, '제2조', true);
  const newArticle = state.evidence.at(-1);
  const blocked = await f.review(state, newArticle);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.findings.filter(x => x.code === 'STATUTE_ARTICLE_RESEARCH_REQUIRED').length, 1);
  state = await f.read(state, '제2조');
  assert.equal(state.retrieval_progress.state, 'retrieving');
  assert.notEqual((await f.review(state, newArticle)).status, 'structurally_complete');
  state = await f.finish(state);
  assert.equal((await f.review(state, newArticle)).status, 'structurally_complete');
});

for (const article of ['제2조', '부칙']) {
  test('partial ' + article + ' survives a full first article and clears only on matching retry', async t => {
    let cut = true;
    const f = fixture(t, args => args.jo === article && cut);
    let s = await f.finish(await f.read(await f.start(), '제1조'));
    s = await f.read(s, article);
    assert.equal(s.retrieval_progress.state, 'source_gaps');
    assert.ok((await f.review(s)).findings.some(x => x.code === 'SOURCE_ROLE_BODY_INCOMPLETE'));
    cut = false;
    s = await f.read(s, article);
    assert.equal(s.retrieval_progress.source_gap_count, 0);
  });
}

test('a complete article cannot conceal a failed historical role, including in a split receipt', async t => {
  const f = fixture(t, args => args.jo === '제2조');
  const plan = coveragePlan();
  plan.event_dates.push({ role: 'transfer', value: '2025-03-01', basis: 'provided', precision: 'day', source: '합성 입력' });
  const s = await f.read(await f.finish(await f.read(await f.start(plan), '제1조')), '제2조', true, { transfer: '2025-03-01' });
  const e = s.evidence.at(-1);
  const units = incompleteSourceUnits([e, { ...e, evidence_id: 'other-chunk' }]);
  assert.deepEqual(units.map(x => x.code), ['SOURCE_ROLE_BODY_INCOMPLETE', 'UNAVAILABLE_SOURCE_ROLE']);
  assert.equal(s.retrieval_progress.source_gap_count, 2);
  const review = await f.review(s);
  assert.ok(review.findings.some(x => x.code === 'UNAVAILABLE_SOURCE_ROLE'));
  assert.equal(review.status, 'blocked');
});

test('a refreshed addendum needs its own original read and never becomes a main article', async t => {
  const f = fixture(t);
  let s = await f.finish(await f.read(await f.start(), '제1조'));
  s = await f.read(s, '부칙', true);
  const refresh = s.evidence.at(-1);
  assert.ok((await f.review(s, refresh)).findings.some(x => x.code === 'STATUTE_ARTICLE_RESEARCH_REQUIRED'));
  const count = s.coverage.obligations.length;
  s = await f.read(s, '부칙');
  assert.equal(s.evidence.at(-1).statute_anchor, undefined);
  assert.equal(s.coverage.obligations.length, count);
  assert.equal((await f.review(s, refresh)).status, 'structurally_complete');
});

test('an article match respects issue, version, lawId vs MST and revision, even for equal digits', () => {
  const r = providerResponse('get_law_text', {});
  const direct = { ...adaptResearchEvidence('get_law_text', { lawId: '100', jo: '제1조' }, r),
    revision: 1, issue_ids: ['i'], tool: 'get_law_text' };
  const refresh = { ...adaptResearchEvidence('check_legal_sources', { law_id: '100', article: '제1조' },
    { source_access: 'available', current_result: r.result }), revision: 1, issue_ids: ['i'], tool: 'check_legal_sources' };
  const covered = anchor => coversRefresh([anchor], 'i', refresh, '제1조');
  assert.ok(covered(direct));
  for (const change of [{ issue_ids: ['other'] }, { revision: 2 }, { document_version: '20210101' },
    { statute_anchor: { ...direct.statute_anchor, name: '합성법' } }, { statute_anchor: { ...direct.statute_anchor, mst: '100' } },
    { statute_anchor: { ...direct.statute_anchor, law_id: '999' } }])
    assert.equal(covered({ ...direct, ...change }), false);
  const mixed = { ...direct, units: [...direct.units, { ...direct.units[0], role: 'transfer', source_access: 'unavailable' }] };
  assert.equal(hasCompleteBody(mixed), false);
  const { manifest, evidence } = splitDocument(mixed, 8192);
  assert.equal(manifest.complete, false);
  assert.equal(verifyManifest({ ...manifest, complete: true }, evidence), false);
  const partial = { ...direct, body_scope: 'partial', arguments_hash: 'same' };
  assert.ok(effectiveEvidence([partial, { ...mixed, arguments_hash: 'same' }]).includes(partial));
});

for (const check of [false, true]) test('an exemption must link to the right article of a ' + (check ? 'refreshed' : 'direct') + ' read', async t => {
  const f = fixture(t), plan = coveragePlan();
  plan.facts.push({ id: 'registration', description: '등록 여부', status: 'unknown', value: null, source: '' });
  plan.issues[0].required_fact_ids.push('registration');
  let s = await f.finish(await f.read(await f.start(plan), '제1조'));
  s = await f.read(s, undefined, check);
  const refresh = s.evidence.at(-1);
  assert.deepEqual(refresh.passages.map(p => p.article), ['제1조', '제2조']);
  const [first, second] = refresh.passages.map(p => ({ evidence_id: refresh.evidence_id, passage_id: p.passage_id,
    quote: p.text, relation: 'direct', reason: '합성 검토' }));
  const requirement = s.requirements.find(r => r.target.id === 'registration');
  const assess = () => f.run('update_legal_research', { ...f.ref(s), expected_state_version: s.state_version,
    requirement_assessments: [{ requirement_id: requirement.requirement_id, status: 'not_required_for_question',
      reason: '등록 여부는 무관', basis: { kind: 'source', version: refresh.document_version, citation: second } }] });
  if (check) {
    await assert.rejects(assess(), { code: 'STATUTE_ARTICLE_RESEARCH_REQUIRED' });
    s = await f.read(s, '제2조');
  }
  s = await f.finish(await assess());
  assert.equal(s.coverage.obligations.length, 14, 'two articles have the same obligations whether read together or separately');
  const input = coverageReview(s);
  if (check) input.analysis[0].legal_basis.statutes.push({ citation: first, version: refresh.document_version,
    date_roles: [], reason: '현행 제1조 확인' });
  const review = await f.run('review_legal_reasoning', input);
  assert.ok(review.findings.some(x => x.code === 'REQUIREMENT_APPLICABILITY_LINK_REQUIRED'));
  assert.notEqual(review.status, 'structurally_complete');
  input.analysis[0].legal_basis.statutes.push({ citation: second, version: refresh.document_version, date_roles: [], reason: '등록 요건 검토' });
  const linked = await f.run('review_legal_reasoning', input);
  assert.ok(!linked.findings.some(x => x.code === 'REQUIREMENT_APPLICABILITY_LINK_REQUIRED'));
  assert.equal(linked.status, 'structurally_complete', JSON.stringify(linked.findings));
});

for (const location of ['claim', 'temporal', 'test', 'application', 'answer']) {
  test('a background citation cannot borrow the first article in ' + location, async t => {
    const f = fixture(t);
    let s = await f.finish(await f.read(await f.start(), '제1조'));
    s = await f.read(s, undefined, true);
    const e = s.evidence.at(-1);
    const [first, second] = e.passages.map(p => ({ evidence_id: e.evidence_id, passage_id: p.passage_id,
      quote: p.text, relation: 'background', reason: '별도 조문 비교' }));
    const input = ['claim', 'temporal'].includes(location) ? coverageReview(s) : reasoningInput(s);
    const a = input.analysis[0];
    a.legal_basis.statutes.push({ citation: { ...first, relation: 'direct' }, version: e.document_version, date_roles: [], reason: '확인' });
    // Keep an independent direct citation and a valid scope assessment: only article 2 is missing.
    const list = { claim: a.claims[0].citations, temporal: a.legal_basis.temporal_application.citations,
      test: a.legal_tests?.[0].citations, application: a.claims[0].application?.[0].citations, answer: input.answer_blocks?.[0].citations };
    list[location].push(second);
    const result = await f.run('review_legal_reasoning', input);
    assert.equal(result.status, 'blocked');
    for (const code of ['STATUTE_ARTICLE_RESEARCH_REQUIRED', 'STATUTE_REVIEW_REQUIRED'])
      assert.equal(result.findings.filter(x => x.code === code).length, 1);
  });
}

test('an as-of read cannot go behind an enactment already in force by that day', async t => {
  const f = coverageFixture((name, args) => {
    const r = providerResponse(name, args);
    if (args.efYd) r.result.content[0].text = r.result.content[0].text.replace('20200101', '20140101');
    return r;
  });
  t.after(() => f.service.close());
  let s = await f.finish(await f.law(await f.start()));
  for (const efYd of ['20200101', '20220101']) {
    s = await f.api('research_legal_sources', s, { tool: 'get_law_text', purpose: 'timing', issue_ids: ['case'],
      candidate_id: s.coverage.candidates.find(c => c.statute).candidate_id, arguments: { mst: '200', jo: '제1조', efYd } });
    assert.equal(s.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  }
});

for (const [label, selection] of [['annex', { jo: '부칙' }], ['all articles', {}], ['as-of', { jo: '제1조', efYd: '20150101' }]]) {
  test('candidate recovery requires a later successful read of the requested ' + label, async t => {
    let fail = false, effective = '20200101';
    const f = coverageFixture((name, args) => {
      if (name === 'get_law_text' && fail) throw new LawMcpError(504, 'MCP_TIMEOUT', 'fixture');
      const response = providerResponse(name, args);
      if (name === 'get_law_text') {
        const block = response.result.content[0];
        if (args.jo === '부칙') block.text = '법령명: 소득세법\n시행일: 20200101\n부칙 <제1호>\n공포일부터 시행한다.';
        if (args.efYd) block.text = block.text.replace('20200101', effective);
      }
      return response;
    });
    t.after(() => f.service.close());
    let s = await f.finish(await f.law(await f.start()));
    const candidate_id = s.coverage.candidates.find(c => c.statute).candidate_id;
    const purpose = s.attempts.findLast(a => a.tool === 'get_law_text').purpose;
    const read = args => f.api('research_legal_sources', s, { candidate_id, purpose, issue_ids: ['case'],
      tool: 'get_law_text', arguments: { mst: '200', ...args } });
    fail = true;
    s = await read(selection);
    const failure = s.attempts.at(-1);
    assert.equal(failure.error_code, 'MCP_TIMEOUT');
    const unresolved = () => s.coverage.incomplete_attempts.some(a => a.attempt_id === failure.attempt_id);
    assert.ok(unresolved());
    fail = false;
    s = await read({ jo: '제1조' });
    assert.ok(unresolved(), 'a later article-only read cannot replace this failure');
    const blocked = await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
    assert.ok(blocked.findings.some(x => x.code === 'SEARCH_INCOMPLETE'));
    if (selection.efYd) {
      s = await read(selection);
      assert.equal(s.attempts.at(-1).error_code, 'CANDIDATE_DOCUMENT_MISMATCH', 'a current body postdates the requested day');
      assert.ok(unresolved());
      effective = '20140101'; // The law in force on the requested day took effect earlier.
    }
    s = await read(selection);
    assert.equal(s.attempts.at(-1).status, 'completed');
    assert.ok(s.coverage.resolved_attempts.some(a => a.attempt_id === failure.attempt_id && a.resolved_by_attempt_id === s.attempts.at(-1).attempt_id));
    if (selection.jo === '부칙') assert.equal(s.evidence.at(-1).statute_anchor, undefined);
    const recovered = await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
    assert.equal(recovered.status, 'structurally_complete', JSON.stringify(recovered.findings));
  });
}
