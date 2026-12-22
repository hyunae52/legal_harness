import test from 'node:test';
import assert from 'node:assert/strict';
import { getLawText } from 'korean-law-mcp/tools/law-text';
import { getPrecedentText } from 'korean-law-mcp/tools/precedents';
import { coverageActor, coverageFixture, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

function fixture(t, respond) {
  const f = coverageFixture(respond);
  t.after(() => f.service.close());
  return f;
}
const review = (f, input) => f.service.run('review_legal_reasoning', coverageActor, input);
const read = (f, s, tool, args, purpose = 'support') => f.api('research_legal_sources', s,
  { issue_ids: ['case'], tool, arguments: args, purpose });
async function complete(f, s) {
  for (let i = 0; i < 12 && s.retrieval_progress.next_step; i++) s = await f.run(s);
  return s;
}
function submitAuthority(f, s, e, kind) {
  const input = coverageReview(s), a = input.analysis[0], p = e.passages.at(-1);
  a.claims[0].citations = [{ evidence_id: e.evidence_id, passage_id: p.passage_id,
    quote: p.text.trim(), relation: 'direct', reason: '합성 근거' }];
  a.legal_basis.authorities = [{ evidence_id: e.evidence_id, kind, disposition: 'applied',
    statute_evidence_ids: [a.legal_basis.statutes[0].citation.evidence_id], law_version_relation: 'same_rule',
    reason: '합성 검토', subsequent_review: { status: 'addressed', reason: '후속 검색 확인', citations: [],
      search_attempt_ids: s.coverage.obligations.filter(o => o.purpose === 'subsequent').flatMap(o => o.attempt_ids) } }];
  return review(f, input);
}

test('제1조만 검토하고 뒤에 붙은 제2조 문구를 인용하면 차단해야 한다', async t => {
  const quote = '제2조만의 합성 본문으로 취득을 인정한다.';
  const units = [
    { 조문번호: '1', 조문여부: '조문', 조문제목: '목적', 조문내용: '제1조(목적) 첫 조문의 합성 본문.' },
    { 조문번호: '2', 조문여부: '조문', 조문제목: '제1항의 적용 특례', 조문내용: '제2조(제1항의 적용 특례) ' + quote },
  ];
  const f = fixture(t, async (tool, args) => tool === 'get_law_text'
    ? { result: await getLawText({ getLawText: async () => JSON.stringify({ 법령: {
      기본정보: { 법령명_한글: '소득세법', 시행일자: '20200101' }, 조문: { 조문단위: units },
    } }) }, args) } : providerResponse(tool, args));
  const broad = await read(f, await f.start(), 'get_law_text', { lawId: '100' });
  assert.equal(broad.evidence[0].body_scope, 'discovery_only');
  assert.deepEqual(broad.evidence[0].ambiguous_articles, ['제1조', '제2조']);
  assert.ok(broad.evidence[0].passages.every(p => !p.article));
  const provisional = coverageReview(broad);
  provisional.analysis[0].claims[0].citations[0].quote = quote;
  assert.equal((await review(f, provisional)).status, 'blocked');
  const s = await complete(f, await read(f, broad, 'get_law_text', { lawId: '100', jo: '제1조' }));
  const input = coverageReview(s), a = input.analysis[0];
  const first = a.legal_basis.statutes[0].citation;
  first.quote = '첫 조문의 합성 본문.';
  a.claims[0].citations = [{ ...first, quote }];
  assert.deepEqual(s.evidence[1].passages.map(p => p.article), ['제1조']);
  const result = await review(f, input);
  assert.equal(result.status, 'blocked');
  assert.ok(result.findings.some(x => x.code === 'QUOTE_MISMATCH'));
  a.claims[0].citations = [first];
  assert.equal((await review(f, input)).status, 'structurally_complete');
});

const samples = [
  ['판결요지만 있는 경우', { 판결요지: '합성 요지만 있다.' }, 'blocked'],
  ['판결요지 안에 전문 표제가 있는 경우', { 판결요지: '합성 요지.\n【판결전문】\n별건 인용부분.' }, 'blocked'],
  ['전문에 요지 다음 주문과 이유가 있는 경우',
    { 판례내용: '【판시사항】\n기준은?\n【판결요지】\n합성 요지.\n【주문】\n기각한다.\n【이유】\n합성 전체 이유.' }, 'structurally_complete'],
  ['주문과 이유만 있는 전문', { 판례내용: '【주문】\n기각한다.\n【이유】\n합성 전체 이유.' }, 'structurally_complete'],
];
for (const [i, [name, fields, expected]] of samples.entries()) test(name, async t => {
  const args = { domain: 'precedent', id: String(98432 + i), full: true };
  const result = await getPrecedentText({ fetchApi: async () => JSON.stringify({ PrecService: {
    법원명: '대법원', 사건명: '합성 판결', 사건번호: '2025두456', 선고일자: '20250301', ...fields,
  } }) }, args);
  const f = fixture(t, (tool, input) => tool === 'get_decision_text' ? { result } : providerResponse(tool, input));
  const s = await complete(f, await read(f, await f.law(await f.start()), 'get_decision_text', args));
  const e = s.evidence.find(e => e.tool === 'get_decision_text');
  assert.equal(e.body_scope, expected === 'blocked' ? 'partial' : 'body_returned');
  assert.equal((await submitAuthority(f, s, e, 'supreme_court')).status, expected);
});
