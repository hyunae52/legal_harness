import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageFixture, coverageActor, coveragePlan, coverageReview, providerResponse } from './fixtures/authority-provider.mjs';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { presentResearch } from '../dist/researchPresentation.js';

async function batches(f, state, count = 12) {
  for (let i = 0; i < count; i++) state = await f.run(state);
  return state;
}
function counts(calls, tool) {
  const out = new Map();
  for (const call of calls.filter(c => c.name === tool)) {
    const key = JSON.stringify(call.args);
    out.set(key, (out.get(key) ?? 0) + 1);
  }
  return [...out.values()];
}
for (const failure of ['unproved-empty', 'partial', 'timeout', 'provider-timeout']) {
  test(`C4: ${failure} is bounded across fresh job IDs and does not starve other searches`, async () => {
    const f = coverageFixture((name, args) => {
      if (name === 'search_decisions') {
        if (failure === 'timeout') throw new LawMcpError(504, 'MCP_TIMEOUT', 'Offline timeout');
        if (failure === 'provider-timeout') throw new LawMcpError(502, 'MCP_TOOL_ERROR', 'Offline provider timeout', {
          isError: true, content: [{ type: 'text', text: '❌ [REQUEST_TIMEOUT] 합성 공급자 시간 초과' }],
        });
        if (failure === 'unproved-empty') throw new LawMcpError(502, 'MCP_TOOL_ERROR', 'Offline empty', {
          isError: true, content: [{ type: 'text', text: "[NOT_FOUND] '합성 검색' 판례 검색 결과가 없습니다." }],
        });
        return { result: { content: [{ type: 'text', text: '판례 검색 결과 (총 0건, 1페이지)\n검색 보정: 범위를 변경했다.' }] } };
      }
      return providerResponse(name, args);
    });
    try {
      const state = await batches(f, await f.law(await f.start()));
      assert.ok(f.calls.some(c => c.name === 'search_tax_decisions'), 'other required source families must run');
      const seen = counts(f.calls, 'search_decisions');
      assert.ok(seen.length >= 2);
      assert.ok(seen.every(n => n <= (failure.includes('timeout') ? 2 : 1)), JSON.stringify(seen));
      assert.equal(state.retrieval_progress.next_step, null);
      assert.equal(state.retrieval_progress.state, 'source_gaps');
      assert.ok(state.coverage.obligations.some(o => !o.status.startsWith('completed')));
      if (failure === 'unproved-empty') assert.ok(state.coverage.obligations.some(o => o.gap === 'SEARCH_EMPTY_UNPROVED'));
      const review = await f.service.run('review_legal_reasoning', coverageActor, coverageReview(state));
      assert.equal(review.status, 'blocked');
      assert.equal(review.question_scope_complete, false);
    } finally { f.service.close(); }
  });
}

test('C4: one broadened discovery retains real candidates without claiming unproved search completion', async () => {
  let narrow;
  const f = coverageFixture((name, args) => {
    if (name === 'search_decisions' && args.query === narrow) return { result: { isError: true,
      content: [{ type: 'text', text: '[NOT_FOUND] 합성 판례 검색 결과가 없습니다.' }] } };
    if (name === 'search_decisions') return { result: { content: [{ type: 'text',
      text: '판례 검색 결과 (총 1건, 1페이지)\n[123] 확장 검색 후보\n  사건번호: 2025두1\n  법원: 대법원\n  선고일: 2025.01.01' }] } };
    return providerResponse(name, args);
  });
  try {
    let state = await f.law(await f.start()); narrow = state.retrieval_progress.next_step.arguments.query;
    state = await f.run(state, { max_steps: 1 });
    const broad = state.retrieval_progress.next_step.arguments.query;
    assert.notEqual(broad, narrow);
    state = await f.run(state, { max_steps: 1 });
    assert.equal(f.calls.filter(c => c.name === 'search_decisions' && c.args.query === narrow).length, 1);
    assert.equal(f.calls.filter(c => c.name === 'search_decisions' && c.args.query === broad).length, 1);
    assert.equal(state.coverage.candidates.find(c => c.identity.document_id === '123').discovery_role, 'primary');
    assert.ok(state.coverage.obligations.some(o => o.gap === 'SEARCH_EMPTY_UNPROVED' && o.status === 'partial'));
  } finally { f.service.close(); }
});

test('C4: a permanently failing candidate body is attempted once and remains an explicit gap', async () => {
  let query, bodyCalls = 0;
  const f = coverageFixture((name, args) => {
    if (name === 'get_decision_text') { bodyCalls++; throw new LawMcpError(409, 'CANDIDATE_DOCUMENT_MISMATCH', 'Offline mismatched body'); }
    if (name === 'search_decisions' && args.query === query) return { result: { content: [{ type: 'text',
      text: '판례 검색 결과 (총 1건, 1페이지)\n[123] 합성 취득 판결\n  사건번호: 2025두1\n  법원: 대법원\n  선고일: 2025.01.01' }] } };
    return providerResponse(name, args);
  });
  try {
    let state = await f.law(await f.start()); query = state.retrieval_progress.next_step.arguments.query;
    state = await batches(f, state);
    assert.equal(bodyCalls, 1);
    assert.equal(state.retrieval_progress.next_step, null);
    assert.ok(state.retrieval_progress.missing_body_candidate_ids.length > 0);
    assert.equal(state.retrieval_progress.state, 'source_gaps');
  } finally { f.service.close(); }
});

test('C4: rate-limit delay is honored while other obligations continue, then permits one retry', async () => {
  let now = Date.parse('2026-12-20T00:00:00Z'), query, attempts = 0;
  const f = coverageFixture((name, args) => {
    if (name === 'search_decisions' && args.query === query && ++attempts === 1) throw new LawMcpError(429, 'MCP_TOOL_ERROR', 'Offline rate limit', {
      isError: true, content: [], structuredContent: { ok: false, error: { code: 'RATE_LIMITED', detail: { retryAfterSec: 2 } } },
    });
    return providerResponse(name, args);
  }, { now: () => now });
  try {
    let state = await f.law(await f.start()); query = state.retrieval_progress.next_step.arguments.query;
    state = await batches(f, state, 8);
    assert.equal(attempts, 1);
    assert.ok(f.calls.some(c => c.name === 'search_tax_decisions'));
    assert.equal(state.retrieval_progress.state, 'waiting_for_retry');
    assert.equal(state.retrieval_progress.retry_after_ms, 2000);
    const presented = presentResearch('run_required_legal_research', {}, state);
    assert.equal(presented.next_step_guide.stage, 'wait');
    assert.equal(presented.retrieval_progress.retry_after_ms, 2000);
    now += 2000;
    state = await f.finish(state);
    assert.equal(attempts, 2);
    assert.equal(state.retrieval_progress.state, 'ready_for_analysis');
  } finally { f.service.close(); }
});

test('C4: a new fact revision gets its own retry budget without erasing prior failures', async () => {
  const f = coverageFixture((name, args) => {
    if (name === 'search_decisions') throw new LawMcpError(502, 'MCP_TOOL_ERROR', 'Permanent offline failure');
    return providerResponse(name, args);
  });
  try {
    let state = await batches(f, await f.law(await f.start()));
    const oldFailures = state.attempts.filter(a => a.status === 'failed').map(a => a.attempt_id);
    const before = f.calls.filter(c => c.name === 'search_decisions').length;
    state = await f.api('update_legal_research', state, { plan: coveragePlan() });
    state = await f.run(await f.law(state), { max_steps: 1 });
    assert.equal(f.calls.filter(c => c.name === 'search_decisions').length, before + 1);
    assert.ok(oldFailures.every(id => state.attempts.some(a => a.attempt_id === id)));
  } finally { f.service.close(); }
});
