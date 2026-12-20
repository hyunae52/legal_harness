import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageFixture, coverageActor, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';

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
