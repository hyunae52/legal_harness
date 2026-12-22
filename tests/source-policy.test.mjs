import assert from 'node:assert/strict';
import test from 'node:test';
import { getLawText } from 'korean-law-mcp/tools/law-text';
import { getPrecedentText } from 'korean-law-mcp/tools/precedents';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { coverageActor, coverageFixture, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

for (const [i, jo] of ['제120조', '012002'].entries()) {
  test('a reference at the start of a provision preserves the requested article through every lookup, ' + jo, async t => {
    // The pinned renderer caches by statute and JO. Each case owns its own version.
    const lawId = String(98100 + i), mst = String(98200 + i), calls = [];
    const article = i ? '제120조의2' : '제120조';
    const body = '제119조에도 불구하고 특례를 적용한다.' + (i ? '\n1. 합성 첫 호' : '');
    const f = coverageFixture(async (tool, args) => {
      if (tool === 'get_law_text') return { result: await getLawText({ getLawText: async request => {
        calls.push([request.lawId ?? request.mst, request.jo]);
        return JSON.stringify({ 법령: { 기본정보: { 법령명_한글: '소득세법', 시행일자: '20200101' },
          조문: { 조문단위: { 조문번호: '120', 조문가지번호: i ? '2' : '0', 조문제목: i ? '합성' : '', 조문여부: '조문',
            조문내용: article + ' ' + body } } } });
      } }, args) };
      const response = providerResponse(tool, args);
      if (tool === 'search_law') {
        const block = response.result.content[0];
        block.text = block.text.replace('법령ID: 100', '법령ID: ' + lawId).replace('MST: 200', 'MST: ' + mst);
      }
      return response;
    });
    t.after(() => f.service.close());
    const initial = await f.api('research_legal_sources', await f.start(), {
      issue_ids: ['case'], purpose: 'timing', tool: 'get_law_text', arguments: { lawId, jo },
    });
    assert.deepEqual(initial.evidence[0].statute_anchor?.articles, [article]);
    assert.equal(initial.evidence[0].passages[0].text, body);
    const state = await f.finish(initial);
    const code = i ? '012002' : '012000';
    assert.deepEqual(calls, [[lawId, code], [mst, code]]);
    assert.equal(f.calls.find(c => c.name === 'search_decisions').args.query, '소득세법 ' + article);
    assert.equal((await f.service.run('review_legal_reasoning', coverageActor, coverageReview(state))).status, 'structurally_complete');
  });
}

test('body references, CRLF offsets and separate headings survive a multi-article response', () => {
  const text = '법령명: 합성법\r\n시행일: 20240229\r\n제1조 본문\r\n제3조 에도 불구하고 적용한다.\r\n\r\n제2조의2\r\n합성 조문.';
  const result = { content: [{ type: 'resource' }, { type: 'text', text }] };
  const e = adaptResearchEvidence('get_law_text', { lawId: '100' }, { result });
  assert.deepEqual(e.statute_anchor?.articles, ['제1조', '제2조의2']);
  assert.deepEqual(e.passages.map(p => p.text), ['제3조 에도 불구하고 적용한다.', '합성 조문.']);
  for (const p of e.passages) {
    assert.equal(p.field, 'content[1].text');
    assert.equal(text.slice(p.start, p.end), p.text);
  }
});

test('a wrong article cannot enter via initial reads or refreshes, even when its text mentions the requested article', () => {
  const result = { content: [{ type: 'text', text: '법령명: 합성법\n시행일: 20240229\n제7조의2 적용\n제7조 에도 불구하고 적용한다.' }] };
  for (const e of [
    adaptResearchEvidence('get_law_text', { lawId: '100', jo: '000700' }, { result }),
    adaptResearchEvidence('check_legal_sources', { law_id: '100', article: '제7조' }, { current_result: result, source_access: 'available' }),
  ]) {
    assert.equal(e.outcome, 'failed');
    assert.equal(e.error_code, 'CANDIDATE_DOCUMENT_MISMATCH');
    assert.equal(e.statute_anchor, undefined);
    assert.deepEqual(e.passages, []);
  }
});

test('numbered paragraphs stay in the exact opinion text, missing case numbers never become subsequent searches', async t => {
  const args = { domain: 'precedent', id: '97811', full: true };
  const reasons = '[1]\n합성 이유 하나\n[2]\n합성 이유 둘';
  const result = await getPrecedentText({ fetchApi: async () => JSON.stringify({ PrecService: {
    법원명: '대법원', 사건명: '합성 판결', 선고일자: '20250301', 판례내용: '【주문】\n상고를 기각한다.\n【이유】\n' + reasons,
  } }) }, args);
  const f = coverageFixture((tool, input) => tool === 'get_decision_text' ? { result } : providerResponse(tool, input));
  t.after(() => f.service.close());
  const state = await f.finish(await f.api('research_legal_sources', await f.law(await f.start()),
    { issue_ids: ['case'], purpose: 'support', tool: 'get_decision_text', arguments: args }));
  const e = state.evidence.find(e => e.tool === 'get_decision_text');
  assert.equal(e.identity.document_number, null);
  assert.equal(e.body_scope, 'body_returned');
  assert.ok(e.passages.some(p => p.text.includes(reasons)));
  for (const p of e.passages) assert.equal(result.content[0].text.slice(p.start, p.end), p.text);
  assert.ok(!f.calls.some(c => c.args.query?.includes('N/A')));
  assert.ok(state.coverage.preparation_gaps.some(g => g.code === 'SUBSEQUENT_IDENTITY_PENDING'));
  assert.equal((await f.service.run('review_legal_reasoning', coverageActor, coverageReview(state))).status, 'blocked');
});

test('only the outer opinion field establishes which nested reasons belong to the precedent', async () => {
  let id = 97820;
  const read = async fields => {
    const args = { domain: 'precedent', id: String(++id), full: true };
    const result = await getPrecedentText({ fetchApi: async () => JSON.stringify({ PrecService: {
      법원명: '대법원', 사건명: '합성 판결', 사건번호: '2025두1', 선고일자: '20250301', ...fields,
    } }) }, args);
    assert.match(result.content[0].text, fields.판례내용 ? /[^\r\n]\r?\n$/ : /[^\r\n](?:\r?\n){2}$/,
      'Recheck decisionText because the korean-law-mcp precedent field terminator changed');
    const e = adaptResearchEvidence('get_decision_text', args, { result });
    for (const p of e.passages) assert.equal(result.content[0].text.slice(p.start, p.end), p.text);
    return e;
  };
  for (const heading of ['【판결전문】', '[전문]', '전문:', '\n전문:']) {
    const e = await read({ 판결요지: '요지에 인용한 다른 판결\n' + heading + '\n인용문\n【이유】\n다른 사건의 이유.' });
    assert.equal(e.body_scope, 'partial', heading);
  }
  assert.equal((await read({ 판결요지: '요약', 참조판례: '다른 판결' })).body_scope, 'partial');
  const nested = '【판시사항】\n합성 쟁점\n【판결요지】\n요약\n【참조판례】\n다른 판결\n【주문】\n기각한다.';
  assert.equal((await read({ 판례내용: nested })).body_scope, 'partial');
  const e = await read({ 판결요지: '별도 요약', 판례내용: nested + '\n【이유】\n본건 판결 이유.' });
  assert.equal(e.body_scope, 'body_returned');
  assert.equal(e.passages.at(-1).text.trim(), '본건 판결 이유.');
  assert.ok(!e.passages.some(p => p.text.includes('다른 판결')));
});

test('an invalid NTS production date cannot justify dropping a requirement', async t => {
  const doc = { ntstDcmId: '123456789012345678', documentType: '심판청구', productionDate: '0000-00-00', reasoning: '합성 원문' };
  const f = coverageFixture(() => ({ result: { structuredContent: { document: doc } } }));
  t.after(() => f.service.close());
  const plan = coveragePlan();
  plan.facts.push({ id: 'unclassified', description: '등록 여부', status: 'unknown', value: null, source: '' });
  plan.issues[0].required_fact_ids.push('unclassified');
  const state = await f.api('research_legal_sources', await f.start(plan), {
    tool: 'get_tax_document', issue_ids: ['case'], purpose: 'context', arguments: { ntst_dcm_id: doc.ntstDcmId },
  });
  const e = state.evidence[0], requirement = state.requirements.find(r => r.target.id === 'unclassified');
  assert.equal(e.identity.date, null);
  assert.equal(e.document_version, 'unknown');
  await assert.rejects(() => f.api('update_legal_research', state, { requirement_assessments: [{
    requirement_id: requirement.requirement_id, status: 'not_required_for_question', reason: '합성 검토',
    basis: { kind: 'source', version: doc.productionDate, citation: {
      evidence_id: e.evidence_id, passage_id: e.passages[0].passage_id, quote: doc.reasoning, relation: 'direct', reason: '합성 근거',
    } },
  }] }), { code: 'REQUIREMENT_VERSION_MISMATCH' });
});
