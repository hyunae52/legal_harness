import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ServiceError } from '../dist/contracts.js';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { presentResearch } from '../dist/researchPresentation.js';
import { coverageActor, coverageFixture, providerResponse } from './fixtures/authority-provider.mjs';

test('local MCP contention twice leaves the exact search available to the automatic runner after backoff', async t => {
  let now = 0, calls = 0;
  const f = coverageFixture((tool, args) => {
    if (tool === 'search_tax_interpretations' && ++calls <= 2)
      throw new LawMcpError(429, 'MCP_AT_CAPACITY', 'busy before dispatch');
    return providerResponse(tool, args);
  }, { now: () => now });
  t.after(() => f.service.close());
  let s = await f.law(await f.start());
  for (let n = 0; n < 10 && s.retrieval_progress.next_step; n++) {
    s = await f.run(s);
    if (s.job.error_code === 'MCP_AT_CAPACITY') {
      assert.equal(s.retrieval_progress.state, 'waiting_for_retry');
      assert.equal(s.retrieval_progress.next_step, null);
      assert.ok(!s.coverage.obligations.some(o => o.retry_exhausted));
      now += s.retrieval_progress.retry_after_ms;
      s = await f.service.run('get_legal_research', coverageActor, { research_id: s.research_id });
    }
  }
  assert.ok(calls > 2);
  assert.equal(s.retrieval_progress.state, 'ready_for_analysis');
});

test('refusals are auditable and replayable without consuming dispatched work, including a mixed batch', async t => {
  let now = 0, checks = 0;
  const f = coverageFixture(undefined, { now: () => now, limits: { maxAttempts: 3 },
    beforeSourceCall() { if (++checks === 2 || checks === 4) throw new ServiceError(429, 'LOOKUP_RATE_LIMIT'); } });
  t.after(() => f.service.close());
  const s = await f.law(await f.start());
  const request = { request_id: randomUUID() };
  const denied = await f.run(s, request);
  assert.equal(denied.job.status, 'failed');
  assert.equal(denied.remaining_attempts, 2);
  assert.equal(denied.recovery.next_action, 'wait_for_shared_resources');
  const summary = presentResearch('run_required_legal_research', request, denied);
  assert.equal(summary.next_step_guide.stage, 'wait');
  assert.equal(summary.retrieval_progress.next_step, null);
  const deferred = { request_id: randomUUID() };
  for (let n = 0; n < 40; n++) {
    const waiting = await f.run(denied, deferred);
    assert.equal(waiting.job, undefined);
    assert.equal(waiting.state_version, denied.state_version);
    assert.equal(waiting.jobs.length, 2);
    assert.equal(waiting.attempts.length, 2);
  }
  assert.equal(checks, 2);
  now += 61000;
  const mixed = await f.run(denied, deferred);
  assert.equal(mixed.job.attempt_ids.length, 2);
  assert.equal(mixed.job.error_code, 'LOOKUP_RATE_LIMIT');
  assert.equal(mixed.remaining_attempts, 1);
  now += 61000;
  const end = await f.run(mixed, { max_steps: 1 });
  assert.equal(end.remaining_attempts, 0);
  assert.equal(f.calls.length, 3);
  await assert.rejects(f.run(end), e => e.capacity_reason === 'attempts');
  const replay = await f.run(end, request);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.job, denied.job);
  await assert.rejects(f.run(end, { ...request, max_steps: 1 }), e => e.code === 'RESEARCH_REQUEST_CONFLICT');
  assert.equal(checks, 5);
});

for (const code of ['MCP_AT_CAPACITY', 'LOOKUP_RATE_LIMIT', 'MEMORY_PRESSURE']) {
  test(code + ' before page 1 does not suppress restart after a duplicate on page 2', async t => {
    const items = Array.from({ length: 20 }, (_, i) => ({ ntstDcmId: String(i + 1).padStart(18, '0'),
      documentNumber: '서면-2025-' + i, documentType: '질의회신', issuingAgency: '국세청', productionDate: '2025-01-02' }));
    let refuse = false;
    const f = coverageFixture((tool, args) => tool === 'search_tax_interpretations'
      ? providerResponse(tool, args, { total: 21, items: args.page === 1 ? items : [items[0]] })
      : providerResponse(tool, args), { beforeSourceCall() { if (refuse) throw new ServiceError(429, code); } });
    t.after(() => f.service.close());
    let s = await f.law(await f.start());
    const admin = () => s.coverage.obligations.find(o => o.family === 'administrative' && o.purpose === 'neutral');
    for (const page of [1, 1, 2]) {
      refuse = s.attempts.length === 1;
      const step = admin().next_step;
      assert.equal(step.arguments.page, page);
      s = await f.api('research_legal_sources', s, { tool: step.tool, arguments: step.arguments, issue_ids: ['case'], purpose: 'context' });
    }
    assert.equal(admin().gap, 'SEARCH_PAGE_SET_INCONSISTENT');
    assert.equal(admin().next_step.arguments.page, 1);
    refuse = true;
    const restart = admin().next_step;
    s = await f.api('research_legal_sources', s, { tool: restart.tool, arguments: restart.arguments, issue_ids: ['case'], purpose: 'context' });
    assert.equal(admin().gap, 'SEARCH_PAGE_SET_INCONSISTENT');
    assert.equal(admin().next_step.arguments.page, 1);
    assert.equal(f.calls.length, 3);
  });
}
