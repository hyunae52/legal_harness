import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageFixture, coverageActor, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';
import { getLawText } from '../node_modules/korean-law-mcp/build/tools/law-text.js';

for (const variant of ['explicit-default', 'omitted-default', 'searched-before-anchor']) {
  test(`C1: required unread precedent blocks review (${variant})`, async () => {
    let requiredQuery;
    const f = coverageFixture((name, args) => {
      if (name === 'search_decisions' && args.query === requiredQuery) return {
        server: { name: 'korean-law-mcp', version: 'fixture' }, result: { content: [{ type: 'text',
          text: '판례 검색 결과 (총 1건, 1페이지)\n[123] 합성 취득 판결\n  사건번호: 2025두1\n  법원: 대법원\n  선고일: 2025.01.01' }] },
      };
      return providerResponse(name, args);
    });
    try {
      let s = await f.law(await f.start());
      const request = structuredClone(s.retrieval_progress.next_step);
      requiredQuery = request.arguments.query;
      if (variant === 'searched-before-anchor') s = await f.start();
      if (variant === 'omitted-default') delete request.arguments.display;
      s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: request.purpose,
        tool: request.tool, arguments: request.arguments });
      if (variant === 'searched-before-anchor') {
        assert.equal(s.attempts.at(-1).search_scope, 'exploratory');
        s = await f.law(s);
      }
      for (let n = 0; n < 20; n++) {
        const step = s.coverage.obligations.find(o => o.next_step)?.next_step;
        if (!step) break;
        const { obligation_id: _internal, ...request } = step;
        s = await f.api('research_legal_sources', s, request);
      }
      assert.ok(s.coverage.obligations.every(o => o.status.startsWith('completed')));
      for (const candidate of s.coverage.candidates.filter(c => c.statute)) {
        s = await f.api('research_legal_sources', s, { issue_ids: ['case'], purpose: 'timing',
          tool: 'get_law_text', arguments: { mst: candidate.statute.mst, jo: '제1조' } });
      }
      const reviewed = await f.service.run('review_legal_reasoning', coverageActor, coverageReview(s));
      assert.equal(reviewed.status, 'blocked', JSON.stringify(reviewed.findings));
      assert.equal(reviewed.question_scope_complete, false);
      assert.ok(reviewed.findings.some(finding => finding.code === 'CANDIDATE_BODY_REQUIRED'));
      const precedent = s.coverage.candidates.find(c => c.identity.document_id === '123');
      assert.equal(precedent.discovery_role, 'primary');
      assert.ok(s.retrieval_progress.missing_body_candidate_ids.includes(precedent.candidate_id));
    } finally { f.service.close(); }
  });
}

async function renderedLaw(args, { name = '검토용법', count = 25, first = 1 } = {}) {
  const lawData = { 법령: { 기본정보: { 법령명_한글: name, 시행일자: '20200101' },
    조문: { 조문단위: Array.from({ length: count }, (_, i) => ({ 조문여부: '조문', 조문번호: String(first + i), 조문제목: '합성 요건',
      조문내용: `제${first + i}조(합성 요건) 합성 원문 ${first + i}의 요건을 보존한다.` })) },
    부칙: { 부칙단위: [
      { 부칙공포번호: '200', 부칙공포일자: '20200101', 부칙내용: ['제1조(시행일) 이 법은 공포일부터 시행한다.', '제2조(적용례) 개정규정은 이전에 적용하지 않는다.'] },
      { 부칙공포번호: '100', 부칙공포일자: '20190101', 부칙내용: ['제1조(시행일) 이 법은 2019년 7월 1일부터 시행한다.'] },
    ] },
  } };
  const result = await getLawText({ getLawText: async () => JSON.stringify(lawData) }, args);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const response = { server: { name: 'korean-law-mcp', version: '4.15.55' }, result };
  return { result, evidence: adaptResearchEvidence('get_law_text', args, response) };
}
for (const paginated of [false, true]) test(`C2: pinned renderer TOC is discovery only, without statute anchors (${paginated ? 'paged' : 'full'})`, async () => {
  const { evidence } = await renderedLaw({ mst: '990001', ...(paginated ? { offset: 0, limit: 2 } : {}) });
  assert.equal(evidence.body_scope, 'discovery_only');
  assert.equal(evidence.statute_anchor, undefined);
  assert.ok(evidence.passages.every(p => p.body_scope === 'discovery_only'));
});

test('C2: inline addenda survive with their amendment headers and exact source offsets', async () => {
  const { result, evidence } = await renderedLaw({ mst: '990002', jo: '부칙' });
  assert.equal(evidence.body_scope, 'body_returned');
  assert.equal(evidence.statute_anchor, undefined, 'annex article 1 is not main-statute article 1');
  assert.equal(evidence.passages.length, 2);
  assert.match(evidence.passages[0].text, /부칙 <제200호/);
  assert.match(evidence.passages[0].text, /공포일부터 시행한다/);
  assert.match(evidence.passages[0].text, /이전에 적용하지 않는다/);
  assert.match(evidence.passages[1].text, /부칙 <제100호/);
  assert.match(evidence.passages[1].text, /2019년 7월 1일/);
  for (const p of evidence.passages) assert.equal(result.content[0].text.slice(p.start, p.end), p.text);
});

test('C2: pinned renderer navigation is excluded from the final article passage', async () => {
  const { result, evidence } = await renderedLaw({ mst: '990003', jo: '제1조' });
  assert.match(result.content[0].text, /부칙 2건: get_law_text/);
  assert.equal(evidence.body_scope, 'body_returned');
  assert.deepEqual(evidence.statute_anchor.articles, ['제1조']);
  assert.equal(evidence.passages.length, 1);
  assert.equal(evidence.passages[0].text, '합성 원문 1의 요건을 보존한다.');
  assert.equal(result.content[0].text.slice(evidence.passages[0].start, evidence.passages[0].end), evidence.passages[0].text);
});

test('C2: provider commentary is not official text and does not erase later articles', async () => {
  const { result, evidence } = await renderedLaw({ mst: '990004' }, { name: '민법', count: 2, first: 107 });
  assert.match(result.content[0].text, /위험신호/);
  assert.deepEqual(evidence.statute_anchor.articles, ['제107조', '제108조']);
  assert.deepEqual(evidence.passages.map(p => p.text), ['합성 원문 107의 요건을 보존한다.', '합성 원문 108의 요건을 보존한다.']);
  for (const p of evidence.passages) assert.equal(result.content[0].text.slice(p.start, p.end), p.text);
});
