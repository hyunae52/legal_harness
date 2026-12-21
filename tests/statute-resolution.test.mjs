import assert from 'node:assert/strict';
import test from 'node:test';
import { getLawText } from 'korean-law-mcp/tools/law-text';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { presentResearch } from '../dist/researchPresentation.js';
import { candidateRequirement, matchesStatuteRead, matchesStatuteCandidate } from '../dist/statuteRead.js';
import { coverageFixture, providerResponse, coverageActor, coverageReview } from './fixtures/authority-provider.mjs';

// Run the installed version resolver and renderer, replacing only the network.
const xml = '<LawSearch><totalCnt>2</totalCnt>' + [['200', '20200101'], ['199', '20140101']].map(([mst, ef]) =>
  '<law><법령ID>100</법령ID><법령일련번호>' + mst + '</법령일련번호><법령명한글>소득세법</법령명한글>'
  + '<시행일자>' + ef + '</시행일자><공포번호>01111</공포번호></law>').join('') + '</LawSearch>';
const api = {
  async fetchApi() { return xml; },
  async getLawText({ mst, efYd, jo }) {
    if (efYd && mst !== '199') return '{}';
    const unit = jo
      ? { 조문번호: '1', 조문여부: '조문', 조문제목: '합성 규정', 조문내용: '제1조(합성 규정) 합성 원문이다.' }
      : { 조문번호: '0', 조문여부: '전문', 조문내용: '합성 원문이다.' };
    return JSON.stringify({ 법령: { 기본정보: { 법령ID: '100', 법령명_한글: '소득세법', 시행일자: mst === '199' ? '20140101' : '20200101' },
      조문: { 조문단위: [unit] } } });
  },
};
const candidate = { identity: { document_number: null },
  statute: { name: '소득세법', mst: '200', law_id: '100', effective_date: '20200101' } };
const adapt = (args, result) => ({ tool: 'get_law_text', ...adaptResearchEvidence('get_law_text', args, { result }) });
const historical = { mst: '200', efYd: '20150101', jo: '제1조' };

test('all three provider resolution notices preserve unnumbered text at its actual offset and MST', async () => {
  for (const args of [{ mst: '200', efYd: '20150101' }, { mst: '200', efYd: '20140101' }, { lawId: '100', efYd: '20140101' }]) {
    const result = await getLawText(api, args);
    const e = adapt(args, result), [p] = e.passages;
    assert.match(result.content[0].text, /^ℹ️ efYd=/);
    assert.equal(e.body_scope, 'body_returned');
    assert.equal(e.statute_anchor, undefined);
    assert.equal(e.statute_lookup.mst, '199');
    assert.equal(p.text, '합성 원문이다.');
    assert.equal(result.content[0].text.slice(p.start, p.end), p.text);
    assert.ok(matchesStatuteRead(e, candidateRequirement(candidate, args), true));
    assert.ok(!matchesStatuteCandidate(e, candidate.statute));
  }
});

test('the request and the statute actually read remain independently verifiable', async () => {
  const result = await getLawText(api, historical), e = adapt(historical, result);
  const requirement = candidateRequirement(candidate, historical);
  assert.equal(e.identity.statute_resolution.requested_mst, '200');
  assert.equal(e.identity.statute_resolution.as_of, '2015-01-01');
  assert.equal(e.statute_anchor.law_id, undefined);
  assert.equal(e.document_version, '20140101');
  for (const id of [e.document_id, e.identity.document_id, e.units[0].document_id, e.statute_anchor.mst]) assert.equal(id, '199');
  assert.ok(matchesStatuteRead(e, requirement, true));
  assert.ok(!matchesStatuteRead(e, requirement, false));
  assert.ok(!matchesStatuteCandidate(e, { ...candidate.statute, effective_date: null }));
  assert.ok(matchesStatuteCandidate(e, { ...candidate.statute, mst: '199', effective_date: '20140101' }));
  for (const args of [{ mst: '999' }, { mst: '200', lawId: '999' }, { lawId: '999' }]) {
    const other = adapt({ ...args, efYd: historical.efYd, jo: historical.jo }, result);
    assert.ok(!matchesStatuteRead(other, requirement, true));
  }
});

test('an unrelated day, contradictory metadata or a quotation cannot redirect the read', async () => {
  const result = await getLawText(api, historical), text = result.content[0].text;
  const withText = text => ({ content: [{ type: 'text', text }] });
  for (const e of [
    adapt({ mst: '200' }, result), adapt({ ...historical, efYd: '20160101' }, result),
    adapt(historical, withText(text.replace('MST 199', 'MST ?'))),
    adapt(historical, withText(text.replace('시행일: 20140101', '시행일: 20130101'))),
    adapt(historical, withText(text.replace('「소득세법」', '「다른법」'))),
    adaptResearchEvidence('check_legal_sources', { law_id: '100' }, { source_access: 'available', current_result: result }),
  ]) {
    assert.equal(e.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
    assert.equal(e.statute_anchor, undefined);
    assert.deepEqual(e.passages, []);
  }
  const quote = withText(text.slice(text.indexOf('법령명:')) + '\n' + text.split('\n')[0]);
  assert.equal(adapt({ mst: '200' }, quote).identity.statute_resolution, undefined);
});

test('mixed selectors are rejected before the provider can cache an unrelated history under the requested MST', async t => {
  const f = coverageFixture();
  t.after(() => f.service.close());
  const s = await f.start();
  await assert.rejects(f.api('research_legal_sources', s, { tool: 'get_law_text', issue_ids: ['case'], purpose: 'timing',
    arguments: { ...historical, lawId: '999' } }), { code: 'INVALID_INPUT' });
  assert.equal(f.calls.length, 0);
  assert.equal((await f.law(s)).attempts.length, 1);
});

test('an as-of retry can repair its own failure without discharging the current enactment read', async t => {
  let fail = true;
  const f = coverageFixture(async (tool, args) => {
    if (tool !== 'get_law_text' || !args.efYd) return providerResponse(tool, args);
    if (fail) throw new Error('fixture unavailable');
    return { result: await getLawText(api, args) };
  });
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  const { tool, arguments: args } = s.coverage.obligations.find(o => o.purpose === 'amendment').next_step;
  s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'timing', tool, arguments: args });
  const candidate_id = s.coverage.candidates.find(c => c.statute).candidate_id;
  const read = () => f.api('research_legal_sources', s, { candidate_id, issue_ids: ['case'], purpose: 'timing',
    tool: 'get_law_text', arguments: historical });
  s = await read();
  const failure = s.attempts.at(-1);
  assert.equal(failure.status, 'failed');
  fail = false;
  s = await read();
  assert.equal(s.evidence.at(-1).document_id, '199');
  assert.ok(s.coverage.resolved_attempts.some(a => a.attempt_id === failure.attempt_id));
  assert.ok(s.retrieval_progress.missing_body_candidate_ids.includes(candidate_id));
  s = await f.finish(s);
  assert.ok(s.evidence.some(e => e.statute_anchor?.mst === '200' && e.document_version === '20200101'));
  const review = await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
  assert.equal(review.status, 'structurally_complete', JSON.stringify(review.findings));
});

test('an ambiguous candidate remains visible for individual reads and cannot be cited', async t => {
  const f = coverageFixture((tool, args) => {
    const response = providerResponse(tool, args);
    if (tool === 'get_law_text' && !args.jo) response.result.content[0].text =
      '법령명: 소득세법\n시행일: 20200101\n\n제1조 (준용)\n제1조의2 (정의)\n합성 본문';
    return response;
  });
  t.after(() => f.service.close());
  let s = await f.finish(await f.law(await f.start()));
  const candidate_id = s.coverage.candidates.find(c => c.statute).candidate_id;
  const read = args => f.api('research_legal_sources', s, { candidate_id, issue_ids: ['case'], purpose: 'timing',
    tool: 'get_law_text', arguments: { mst: '200', ...args } });
  s = await read({});
  const summary = presentResearch('research_legal_sources', {}, s);
  assert.deepEqual(summary.evidence_index.at(-1).ambiguous_articles, ['제1조', '제1조의2']);
  assert.match(summary.note, /jo/);
  const review = () => f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
  assert.ok((await review()).findings.some(x => x.code === 'BODY_NOT_AVAILABLE'));
  s = await read({ jo: '제1조' });
  assert.equal((await review()).status, 'structurally_complete');
});
