import assert from 'node:assert/strict';
import test from 'node:test';
import { getLawText } from '../node_modules/korean-law-mcp/build/tools/law-text.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';
import { LawMcpError } from '../dist/koreanLawClient.js';

const read = (f, s, args, issue_ids = ['case'], candidate_id) => f.api('research_legal_sources', s,
  { tool: 'get_law_text', arguments: args, issue_ids, purpose: 'context', candidate_id });
const finish = async (f, s) => {
  for (let n = 0; n < 12 && s.retrieval_progress.next_step; n++) s = await f.run(s);
  return s;
};
const review = (f, s, input = coverageReview(s)) => f.service.run('review_legal_reasoning', coverageActor, input);
const amendment = (tool, args) => {
  const response = providerResponse(tool, args);
  if (tool === 'search_law') response.result.content[0].text = response.result.content[0].text.replace('시행일: 20200101', '시행일: 20250101');
  if (tool === 'get_law_text') {
    const block = response.result.content[0];
    if (args.mst) block.text = block.text.replace('20200101', '20250101');
    block.text = block.text.replace('제1조', args.jo);
  }
  return response;
};

test('the pinned law renderer gets one JO per amendment article and both reviews must cite each article', async t => {
  const wire = [];
  const api = { async getLawText({ jo, mst }) {
    if (mst) wire.push([mst, jo]);
    const n = Number(jo.slice(0, 4));
    return JSON.stringify({ 법령: { 기본정보: { 법령명: '소득세법', 시행일자: mst ? '20250101' : '20200101' },
      조문: { 조문단위: { 조문번호: String(n), 조문여부: '조문', 조문제목: '합성 조문',
        조문내용: '제' + n + '조(합성 조문) 합성 취득 요건을 충족하면 적용한다.' } } } });
  } };
  const f = coverageFixture(async (tool, args) => tool === 'get_law_text' ? { result: await getLawText(api, args) } : amendment(tool, args));
  t.after(() => f.service.close());
  let s = await read(f, await f.law(await f.start()), { lawId: '100', jo: '제2조' });
  s = await finish(f, s);
  assert.deepEqual(wire, [['200', '000100'], ['200', '000200']]);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  assert.equal((await review(f, s)).status, 'structurally_complete');
  for (const field of ['statutes', 'temporal']) {
    const input = coverageReview(s), basis = input.analysis[0].legal_basis;
    // Keep the cited claim intact and omit only the first amended article.
    (field === 'statutes' ? basis.statutes : basis.temporal_application.citations).splice(2, 1);
    const result = await review(f, s, input);
    assert.ok(result.findings.some(g => g.code === 'AMENDMENT_VERSION_REVIEW_REQUIRED'));
    assert.equal(result.status, 'blocked');
  }
});

test('manual receipt for another article cannot clear the missing article, even with a matching MST', async t => {
  const f = coverageFixture(amendment);
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'timing', tool: 'search_law', arguments: { query: '소득세법', display: 50 } });
  const id = s.coverage.candidates[0].candidate_id;
  s = await read(f, s, { mst: '200', jo: '제2조' }, ['case'], id);
  // A lawId with the same digits is not a version read.
  s = await read(f, s, { lawId: '200', jo: '제1조' });
  assert.deepEqual(s.retrieval_progress.missing_body_candidate_ids, [id]);
  assert.equal(s.review_worklist[0].next_missing_article, '제1조');
  assert.ok((await review(f, s)).findings.some(g => g.code === 'CANDIDATE_BODY_REQUIRED' && g.detail === id));
  s = await finish(f, s);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  assert.equal((await review(f, s)).status, 'structurally_complete');
});

test('an earlier article cannot resolve a timeout or a mismatched response for a later article', async t => {
  let calls = 0;
  const f = coverageFixture((tool, args) => {
    if (tool === 'get_law_text' && args.mst && args.jo === '제2조') {
      if (++calls === 1) throw new LawMcpError(504, 'MCP_TIMEOUT', 'fixture');
      if (calls === 2) return amendment(tool, { ...args, jo: '제1조' });
    }
    return amendment(tool, args);
  });
  t.after(() => f.service.close());
  let s = await read(f, await f.law(await f.start()), { lawId: '100', jo: '제2조' });
  s = await finish(f, s);
  assert.equal(calls, 2);
  assert.equal(s.retrieval_progress.state, 'source_gaps');
  assert.equal(s.review_worklist[0].next_missing_article, '제2조');
  assert.deepEqual(s.coverage.incomplete_attempts.map(a => a.error_code), ['MCP_TIMEOUT', 'CANDIDATE_DOCUMENT_MISMATCH']);
  s = await read(f, s, { mst: '200', jo: '제2조' });
  assert.equal(s.coverage.incomplete_attempts.length, 0);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
});

test('an unavailable first article stays missing while later amendment articles are still read', async t => {
  const f = coverageFixture((tool, args) => {
    if (tool === 'get_law_text' && args.mst && args.jo === '제1조')
      throw new LawMcpError(404, 'NOT_FOUND', 'fixture');
    return amendment(tool, args);
  });
  t.after(() => f.service.close());
  let s = await read(f, await f.law(await f.start()), { lawId: '100', jo: '제2조' });
  s = await finish(f, s);
  assert.deepEqual(f.calls.filter(c => c.args.mst).map(c => c.args.jo), ['제1조', '제2조']);
  assert.equal(s.retrieval_progress.state, 'source_gaps');
  assert.equal(s.review_worklist[0].next_missing_article, '제1조');
  assert.equal(s.review_worklist[0].status, 'body_required');
  assert.equal(s.coverage.incomplete_attempts.length, 1);
});

test('a review can cite all nine version/article pairs in a three-version investigation', async t => {
  const f = coverageFixture((tool, args) => {
    const response = amendment(tool, args);
    if (tool === 'search_law') {
      response.result.content[0].text = '검색 결과 (총 3건)\n' + [1, 2, 3].map(i =>
        i + '. 합성법\n   - 법령ID: 100\n   - MST: 20' + i + '\n   - 공포일: 20200101 / 시행일: 202' + i + '0101\n').join('');
    }
    if (tool === 'get_law_text') {
      const block = response.result.content[0];
      block.text = block.text.replace('소득세법', '합성법');
      if (args.mst) block.text = block.text.replace('20250101', '202' + args.mst.at(-1) + '0101');
    }
    return response;
  });
  t.after(() => f.service.close());
  let s = await f.start();
  for (const jo of ['제1조', '제2조', '제3조']) s = await read(f, s, { lawId: '100', jo });
  s = await finish(f, s);
  assert.equal(s.evidence.filter(e => e.statute_anchor?.mst).length, 9);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  assert.equal((await review(f, s)).status, 'structurally_complete');
});

test('two issues about the same statute only acquire amendment articles in their own scope', async t => {
  const f = coverageFixture(amendment);
  t.after(() => f.service.close());
  const plan = coveragePlan();
  plan.issues.push({ ...plan.issues[0], id: 'second', question: '다른 조문' });
  let s = await read(f, await f.law(await f.start(plan)), { lawId: '100', jo: '제2조의2' }, ['second']);
  s = await finish(f, s);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  const reads = s.evidence.filter(e => e.statute_anchor?.mst === '200');
  assert.deepEqual(reads.map(e => [e.issue_ids, e.statute_anchor.articles]), [[['case'], ['제1조']], [['second'], ['제2조의2']]]);
});
