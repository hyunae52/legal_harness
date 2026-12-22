import test from 'node:test';
import assert from 'node:assert/strict';
import { searchLaw } from 'korean-law-mcp/tools/search';
import { lawCache } from '../node_modules/korean-law-mcp/build/lib/cache.js';
import { coverageFixture, coverageActor, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';
import { reasoningInput } from './fixtures/reasoning-v2.mjs';
import { observeSearch } from '../dist/researchSearch.js';
import { researchCoverage } from '../dist/researchCoverage.js';
import { conflictsWithStatute } from '../dist/statuteRead.js';

const args = { query: '소득세법', display: 50 };
const read = (f, s, mst, candidate_id) => f.api('research_legal_sources', s,
  { issue_ids: ['case'], purpose: 'context', tool: 'get_law_text', arguments: { mst, jo: '제1조' }, candidate_id });
const review = (f, input) => f.service.run('review_legal_reasoning', coverageActor, input);
const text = value => ({ result: { content: [{ type: 'text', text: value }] } });
const body = (name, day) => text('법령명: ' + name + '\n시행일: ' + day + '\n제1조(목적)\n합성 원문 ' + day);
const xml = rows => '<LawSearch><totalCnt>' + rows.length + '</totalCnt>' + rows.map(([mst, name, day, status]) =>
  '<law><법령일련번호>' + mst + '</법령일련번호><법령명한글>' + name + '</법령명한글><법령ID>100</법령ID>'
  + '<공포일자>' + (day.startsWith('2027') ? '20261201' : '20191201') + '</공포일자><공포번호>20001</공포번호>'
  + '<제개정구분명>일부개정</제개정구분명><법령구분명>법률</법령구분명><시행일자>' + day + '</시행일자>'
  + '<현행연혁코드>' + status + '</현행연혁코드></law>').join('') + '</LawSearch>';

// Only network data is synthetic. Exercise the installed renderer including its
// single example call per MST, multi-day schedule and former-name notice.
async function listing({ current, future = [], past = [] }) {
  lawCache.clear();
  const result = await searchLaw({ searchLaw: async (_q, _k, _d, target, nw) =>
    target === 'eflaw' ? xml(nw === '2' ? future : past) : xml([current]) }, args);
  return result.content.map(c => c.text).join('\n');
}
const schedule = () => listing({ current: ['200', args.query, '20200101', '현행'],
  future: ['20270101', '20270701'].map(day => ['201', args.query, day, '시행예정']) });

test('each explicitly listed effective day of one upcoming MST needs its own read and review', async t => {
  const list = await schedule();
  assert.match(list, /2027-01-01 · 2027-07-01/);
  const f = coverageFixture((name, a) => name === 'search_law' ? text(list)
    : name === 'get_law_text' && a.mst === '201' ? body(args.query, a.efYd) : providerResponse(name, a));
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  for (let n = 0; n < 24 && s.retrieval_progress.next_step; n++) {
    if (s.retrieval_progress.next_step.arguments.efYd === '20270701') {
      assert.equal(s.retrieval_progress.missing_body_candidate_ids.length, 1);
      assert.equal((await review(f, coverageReview(s))).status, 'blocked');
    }
    s = await f.run(s, {max_steps:1});
  }
  assert.deepEqual(f.calls.filter(c => c.args.mst === '201').map(c => c.args.efYd), ['20270101', '20270701']);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  const replay = researchCoverage(s.plan, s.revision, s.evidence, s.attempts);
  assert.deepEqual(replay.candidates.map(c => c.key), s.coverage.candidates.map(c => c.key));
  assert.equal((await review(f, coverageReview(s))).status, 'structurally_complete');
  const input = coverageReview(s);
  input.analysis[0].legal_basis.temporal_application.citations.pop();
  assert.ok((await review(f, input)).findings.some(g => g.code === 'AMENDMENT_VERSION_REVIEW_REQUIRED'));
});

test('a current and a future enactment sharing one MST both select an explicit day', async t => {
  const list = await listing({current:['200', args.query, '20200101', '현행'], future:[['200', args.query, '20270701', '시행예정']]});
  const f = coverageFixture((name,a) => name === 'search_law' ? text(list)
    : name === 'get_law_text' && a.mst ? body(args.query, a.efYd ?? '20270701') : providerResponse(name,a));
  t.after(() => f.service.close());
  const s = await f.finish(await f.law(await f.start()));
  assert.deepEqual(f.calls.filter(c => c.args.mst === '200').map(c => c.args.efYd), ['20200101', '20270701']);
  assert.equal(s.retrieval_progress.state,'ready_for_analysis');
  assert.equal((await review(f,coverageReview(s))).status,'structurally_complete');
});

test('a malformed second day, conflicting example or failure to read the last day cannot complete the schedule', async t => {
  const list = await schedule();
  for (const invalid of [list.replace('2027-07-01', '2027-02-30'), list.replace('efYd="20270101"', 'efYd="20270701"')])
    assert.equal(observeSearch('search_law', args, text(invalid)).status, 'partial');
  const f = coverageFixture((name, a) => name === 'search_law' ? text(list)
    : name === 'get_law_text' && a.mst === '201' ? body(args.query, '20270101') : providerResponse(name, a));
  t.after(() => f.service.close());
  const s = await f.finish(await f.law(await f.start()));
  assert.equal(s.job.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.ok(s.retrieval_progress.missing_body_candidate_ids.length);
  assert.equal((await review(f, coverageReview(s))).status, 'blocked');
});

test('a verified old-name notice promotes the current statute and carries the original JO', async t => {
  const list = await listing({current:['200','신소득세법','20260101','현행'], past:[['199',args.query,'20200101','연혁']]});
  assert.match(list, /제명이 바뀌어/);
  for (const mismatch of ['법령ID 999, MST 200','법령ID 100, MST 999'])
    assert.equal(observeSearch('search_law', args, text(list.replace('법령ID 100, MST 200', mismatch))).status, 'partial');
  const f = coverageFixture((name,a) => {
    if (name === 'search_law') return text(a.query === args.query ? list : list.replace(/^📛.*$/mu, ''));
    if (name === 'get_law_text' && a.mst === '200') return body('신소득세법','20260101');
    return providerResponse(name,a);
  });
  t.after(() => f.service.close());
  const s = await f.finish(await read(f, await f.start(), '199'));
  assert.deepEqual(f.calls.filter(c => c.args.mst === '200').map(c => c.args.jo), ['제1조']);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  assert.equal((await review(f, coverageReview(s))).status, 'structurally_complete');
});

test('law notices compare middle-dot spellings and retain ambiguous non-rename schedules', async () => {
  const list = await listing({current:['200','신소득세법','20260101','현행'], past:[['199',args.query,'20200101','연혁']]});
  const renamed = list.replace('「소득세법」은', '「소득·세법」은').replace('현행은 「신소득세법」', '현행은 「신소득•세법」');
  const obs = observeSearch('search_law', { ...args, query: '소득ㆍ세법' }, text(renamed));
  assert.equal(obs.status, 'complete');
  assert.deepEqual(obs.hits.find(h => h.statute.mst === '200').statute.linked_names, ['소득·세법']);

  const ordinary = providerResponse('search_law', {}).result.content[0].text.replace('총 1건', '총 2건')
    + '2. 소득세법 [현행]\n   - 법령ID: 123\n   - MST: 203\n   - 공포일: 20200101 / 시행일: 20200101\n   - 구분: 법률\n'
    + '🔜 「소득세법」 개정 시행예정 (일부개정, 2026-12-01 공포 제20001호, 시행 2027-01-01) — 시행예정본 조문: get_law_text(mst="205", efYd="20270101")\n';
  const upcoming = observeSearch('search_law', args, text(ordinary));
  assert.equal(upcoming.status, 'complete');
  const version = upcoming.hits.find(h => h.statute.upcoming).statute;
  assert.equal(version.law_id, '');
  assert.equal(version.linked_names, undefined);
});

test('manual MST reads cannot opt out of the listed day by omitting candidate_id', async t => {
  let changed = false;
  const f = coverageFixture((name,a) => name === 'get_law_text' && changed ? body(args.query, '20150101') : providerResponse(name,a));
  t.after(() => f.service.close());
  let s = await f.finish(await f.law(await f.start()));
  const count = s.evidence.length;
  changed = true;
  for (const id of [undefined, s.coverage.candidates[0].candidate_id]) {
    s = await read(f,s,'200',id);
    assert.equal(s.job.error_code,'CANDIDATE_DOCUMENT_MISMATCH');
    assert.equal(s.evidence.length,count);
  }
  changed = false;
  s = await read(f,s,'200');
  assert.deepEqual(s.coverage.incomplete_attempts, []);
});

test('a whole law beyond the article planning limit still checks its listed version', async t => {
  const long = Array.from({length:33}, (_,i) => '제' + (i+1) + '조 제목\n합성 조문').join('\n\n');
  const f = coverageFixture((name,a) => name === 'get_law_text' && !a.jo
    ? text('법령명: 소득세법\n시행일: 20150101\n\n' + long) : providerResponse(name,a));
  t.after(() => f.service.close());
  const s = await f.finish(await f.law(await f.start()));
  const r = await f.api('research_legal_sources', s, {issue_ids:['case'], purpose:'context',
    tool:'get_law_text', arguments:{mst:'200'}});
  assert.equal(r.job.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.equal(r.evidence.length, s.evidence.length);
});

test('a truncated older receipt still checks the listed version and leaves the correct read available', async t => {
  let older = true;
  const f = coverageFixture((name, a) => name === 'get_law_text' && a.mst === '200' && older
    ? text('법령명: 소득세법\n시행일: 20150101\n제1조(목적)\n합성 원문\n[응답 크기 제한]')
    : providerResponse(name, a));
  t.after(() => f.service.close());
  let s = await read(f, await f.law(await f.start()), '200');
  const stale = s.evidence.at(-1);
  assert.equal(stale.body_scope, 'partial');
  assert.equal(stale.statute_lookup.mst, '200');
  older = false;
  for (let i = 0; i < 10 && s.retrieval_progress.next_step; i++) s = await f.run(s);
  assert.ok(s.evidence.some(e => e.statute_anchor?.mst === '200' && e.document_version === '20200101'));
  await assert.rejects(f.api('reuse_legal_evidence', s, { evidence_ids: [stale.evidence_id], issue_ids: ['case'] }),
    { code: 'CANDIDATE_DOCUMENT_MISMATCH' });
  older = true;
  const rejected = await read(f, s, '200');
  assert.equal(rejected.job.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
  assert.equal(rejected.evidence.length, s.evidence.length);
});

test('historical reads consider the applicable versions across a title change on the same MST', async t => {
  const f = coverageFixture();
  t.after(() => f.service.close());
  const s = await f.finish(await f.law(await f.start()));
  const older = s.coverage.candidates.find(c => c.statute?.mst === '200');
  const newer = { ...older, statute: { ...older.statute, effective_date: '20270101', name: '신소득세법' } };
  const read = s.evidence.find(e => e.statute_anchor?.mst === '200');
  const on = day => ({ ...read, identity: { ...read.identity, statute_as_of: day } });
  assert.equal(conflictsWithStatute([older, newer], on('2025-01-01')), false);
  assert.equal(conflictsWithStatute([older, newer], on('2027-07-01')), true);
  const disputed = { ...older, identity: { ...older.identity, status: 'conflict' } };
  assert.equal(conflictsWithStatute([disputed, newer], on('2025-01-01')), true);
});

test('a manual receipt saved before discovery cannot block a fresh read or validate a stale citation in v1 or v2', async t => {
  let early = true;
  const f = coverageFixture((name,a) => name === 'get_law_text' && a.mst && early
    ? body(args.query,'20150101') : providerResponse(name,a), {reasoningV2Enabled:true});
  t.after(() => f.service.close());
  let s = await read(f, await f.law(await f.start()), '200');
  const stale = s.evidence.at(-1);
  early = false;
  for (let i = 0; i < 10 && s.retrieval_progress.next_step; i++) s = await f.run(s);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
  assert.ok(s.evidence.some(e => e.statute_anchor?.mst === '200' && e.document_version === '20200101'));
  await assert.rejects(f.api('reuse_legal_evidence', s, {evidence_ids:[stale.evidence_id],issue_ids:['case']}),
    {code:'CANDIDATE_DOCUMENT_MISMATCH'});
  const clean = coverageReview(s);
  const basis = clean.analysis[0].legal_basis;
  basis.statutes = basis.statutes.filter(a => a.citation.evidence_id !== stale.evidence_id);
  basis.temporal_application.citations = basis.temporal_application.citations.filter(a => a.evidence_id !== stale.evidence_id);
  assert.equal((await review(f,clean)).status,'structurally_complete');
  for (const input of [coverageReview(s), reasoningInput(s)]) {
    const a = input.analysis[0];
    a.claims[0].citations = [a.legal_basis.statutes.find(b => b.citation.evidence_id === stale.evidence_id).citation];
    const r = await review(f,input);
    assert.ok(r.findings.some(g => g.code === 'STATUTE_CANDIDATE_MISMATCH'));
    assert.equal(r.status,'blocked');
    assert.equal(r.question_scope_complete,false);
    assert.equal(r.ready_for_answer,false);
  }
});
