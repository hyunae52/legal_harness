import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ResourceBudgets } from '../dist/resourceBudgets.js';
import { KoreanLawClient, koreanLawOptionsFromEnv } from '../dist/koreanLawClient.js';

const actor = id => ({ kind: 'anonymous', id: 'anon:' + id, rateLimitId: 'peer:' + id });

test('disabled lookup buckets admit sustained work without consuming request or actor budgets', () => {
  const b = new ResourceBudgets({ TAXLAB_LOOKUP_RPM: '0', TAXLAB_LOOKUP_RPM_PER_ACTOR: '0' },
    { now: () => 1000, limits: { requestRpm: 2, actorRequestRpm: 1, maxActors: 1 } });
  for (let i = 0; i < 1000; i++) b.consume(actor(i), 'lookup');
  b.consume(actor('a'), 'request');
  assert.throws(() => b.consume(actor('a'), 'request'), { code: 'REQUEST_RATE_LIMIT' });
  assert.throws(() => b.consume(actor('b'), 'request'), { code: 'RATE_ACTOR_CAPACITY' });
  const refund = b.admitPreAuth('peer:auth');
  assert.throws(() => b.admitPreAuth('peer:auth'), { code: 'REQUEST_RATE_LIMIT' });
  refund(); b.admitPreAuth('peer:auth');
  assert.equal(b.limits.lookupRpm, 0); assert.equal(b.limits.actorLookupRpm, 0);
});

test('global and per-actor lookup buckets can be disabled independently', () => {
  const perActor = new ResourceBudgets({}, { now: () => 1000, limits: { lookupRpm: 0, actorLookupRpm: 1 } });
  perActor.consume(actor('a'), 'lookup');
  assert.throws(() => perActor.consume(actor('a'), 'lookup'), { code: 'LOOKUP_RATE_LIMIT' });
  perActor.consume(actor('b'), 'lookup');
  const global = new ResourceBudgets({}, { now: () => 1000, limits: { lookupRpm: 2, actorLookupRpm: 0, maxActors: 1 } });
  global.consume(actor('a'), 'lookup'); global.consume(actor('b'), 'lookup');
  assert.throws(() => global.consume(actor('c'), 'lookup'), { code: 'LOOKUP_RATE_LIMIT' });
});

test('blank and malformed lookup settings never silently disable a bucket', () => {
  for (const key of ['TAXLAB_LOOKUP_RPM', 'TAXLAB_LOOKUP_RPM_PER_ACTOR']) {
    for (const value of ['', ' ', '-1', '1.5', 'Infinity', 'bad']) {
      assert.throws(() => new ResourceBudgets({ [key]: value }), /limit/i);
    }
  }
});

test('configured provider concurrency carries many real stdio calls through one child', async t => {
  const options = koreanLawOptionsFromEnv({ LAW_OC: 'fixture', KOREAN_LAW_MCP_COMMAND: process.execPath,
    KOREAN_LAW_MCP_ARGS: JSON.stringify([fileURLToPath(new URL('./fixtures/law-mcp-server.mjs', import.meta.url))]),
    KOREAN_LAW_MCP_MAX_CONCURRENT_CALLS: '100' });
  assert.equal(options.maxConcurrentCalls, 100);
  assert.equal(koreanLawOptionsFromEnv({}).maxConcurrentCalls, 3);
  for (const value of ['0', '-1', '', '1.5', 'Infinity']) {
    assert.throws(() => koreanLawOptionsFromEnv({ KOREAN_LAW_MCP_MAX_CONCURRENT_CALLS: value }), /limit/i);
  }
  const client = new KoreanLawClient(options); t.after(() => client.close());
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => client.callTool('search_law', { query: String(i) })));
  assert.equal(new Set(results.map(r => r.result.structuredContent.pid)).size, 1);
  assert.equal(new Set(results.map(r => r.result.structuredContent.callNumber)).size, 100);
});
