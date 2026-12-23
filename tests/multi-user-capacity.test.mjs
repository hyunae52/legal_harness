import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { createApp } from '../dist/app.js';
import { PublicAccess } from '../dist/publicAccess.js';
import { ResearchService } from '../dist/research.js';
import * as budgetsMod from '../dist/resourceBudgets.js';
import { researchCoverage } from '../dist/researchCoverage.js';
import { coveragePlan, providerResponse } from './fixtures/authority-provider.mjs';

const secret = 'test-public-session-secret-0123456789abcdef0123456789abcdef';
const publicEnv = { TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: secret, TAXLAB_TRUST_CLOUDFLARE: '1' };
const basePlan = coveragePlan();

async function startApp(t, opts = {}) {
  const calls = [];
  const law = {
    releaseVersion: '4.15.58',
    listTools: async () => ({ tools: [{ name: 'search_law', description: 'law', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }] }),
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (opts.onCall) return opts.onCall(name, args);
      return { result: { content: [{ type: 'text', text: '검색 결과 (총 0건):\n' }] } };
    },
    close: async () => {},
  };
  const runtime = createApp({ law, env: { ...publicEnv, ...(opts.env ?? {}) }, ...opts.appOptions });
  const server = await new Promise(resolve => { const s = runtime.app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => { await runtime.close(); server.closeAllConnections?.(); await new Promise(resolve => server.close(() => resolve())); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const req = async (path, body, headers = {}, signal) => {
    const init = body === undefined
      ? { method: 'GET', headers, signal }
      : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body), signal };
    const r = await fetch(base + path, init);
    const text = await r.text();
    return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null };
  };
  return { runtime, base, calls, req };
}

test('S-P1-1: default ResearchService admits 3 concurrent independent actors and never self-blocks commit', async () => {
  const gates = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  let dispatched = 0;
  const provider = {
    callTool: async (_tool, args) => {
      const idx = dispatched++;
      await gates[idx].promise;
      return { result: { content: [{ type: 'text', text: '법령명: 소득세법\n시행일: 20250101\n\n제1조 목적\n' + '가'.repeat(5000) + '\n' + String(args.query ?? '') }] } };
    },
  };
  const service = new ResearchService(provider);
  const actors = ['u1', 'u2', 'u3'].map(id => ({ kind: 'anonymous', id: 'anon:' + id, rateLimitId: 'peer:' + id }));
  const starts = await Promise.all(actors.map(a => service.run('start_legal_research', a, { plan: basePlan })));
  const running = starts.map((s, i) => service.run('research_legal_sources', actors[i], {
    research_id: s.research_id, expected_revision: s.revision, issue_ids: ['case'], purpose: 'support',
    tool: 'get_law_text', arguments: { lawId: String(100 + i), jo: '제1조' },
  }));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(dispatched, 3, 'all 3 independent users must dispatch concurrently under default limits');
  gates.forEach(g => g.resolve());
  const results = await Promise.all(running);
  assert.ok(results.every(r => r.job.status === 'completed'), 'all 3 concurrent lookups must commit cleanly');
});

test('S-P1-1: committing a fetched document never double-counts its own transient reservation', async () => {
  const payload = '법령명: 소득세법\n시행일: 20250101\n\n제1조 목적\n' + 'A'.repeat(14_000);
  const provider = { callTool: async () => ({ result: { content: [{ type: 'text', text: payload }] } }) };
  // s1 (~26KB) + empty s2 (~12KB) + transient (100KB) = ~138KB <= maxTotalBytes (155KB) -> admitted.
  // On commit: s1 (~26KB) + populated s2 (~26KB) = ~52KB <= maxRetainedBytes (80KB),
  // whereas double-counting own transient (100KB) would yield ~152KB; keep maxTotalBytes tight at 148KB
  // so old double-counting fails with shared_reservation while fixed commit succeeds.
  const service = new ResearchService(provider, undefined, {
    limits: { maxRetainedBytes: 80_000, maxTotalBytes: 148_000, transientBytes: 100_000, maxSessionBytes: 80_000 },
  });
  const actor = { kind: 'anonymous', id: 'anon:a', rateLimitId: 'peer:a' };
  const s1 = await service.run('start_legal_research', actor, { plan: basePlan });
  const r1 = await service.run('research_legal_sources', actor, {
    research_id: s1.research_id, expected_revision: s1.revision, issue_ids: ['case'], purpose: 'support',
    tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
  });
  assert.equal(r1.job.status, 'completed', JSON.stringify(r1.job));
  const s2 = await service.run('start_legal_research', { kind: 'anonymous', id: 'anon:b', rateLimitId: 'peer:b' }, { plan: basePlan });
  const r2 = await service.run('research_legal_sources', { kind: 'anonymous', id: 'anon:b', rateLimitId: 'peer:b' }, {
    research_id: s2.research_id, expected_revision: s2.revision, issue_ids: ['case'], purpose: 'support',
    tool: 'get_law_text', arguments: { lawId: '101', jo: '제1조' },
  });
  assert.equal(r2.job.status, 'completed', 'commit must exclude the completing token from activeReservations: ' + JSON.stringify(r2.job));
});

test('S-P1-2: idle SSE connections from distinct actors do not starve stateless /mcp requests', async t => {
  const f = await startApp(t, { env: { TAXLAB_MAX_TRANSPORTS: '2', TAXLAB_MAX_SSE_SESSIONS: '4', TAXLAB_MAX_TRANSPORTS_PER_ACTOR: '2' } });
  const clients = [];
  for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
    const c = new Client({ name: 'sse-' + ip, version: '1' });
    const transport = new SSEClientTransport(new URL(f.base + '/sse'), {
      eventSourceInit: { fetch: (url, init) => fetch(url, { ...init, headers: { ...(init?.headers ?? {}), 'cf-connecting-ip': ip } }) },
      requestInit: { headers: { 'cf-connecting-ip': ip } },
    });
    await c.connect(transport);
    clients.push(c);
  }
  t.after(async () => { await Promise.allSettled(clients.map(c => c.close())); });
  // 3 idle SSE sessions are open (> maxTransports=2), yet a 4th actor calling stateless /mcp must succeed!
  const mcp = await f.req('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
    accept: 'application/json, text/event-stream', 'cf-connecting-ip': '198.51.100.4',
  });
  assert.equal(mcp.status, 200, 'stateless /mcp must not be blocked by idle /sse sessions');
});

test('S-P1-6: background research jobs do not block MCP tools/list or /api/validate', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const f = await startApp(t, {
    appOptions: { maxActive: 1, researchOptions: { limits: { yieldMs: 15 } } },
    onCall: async () => { await gate.promise; return { result: { content: [{ type: 'text', text: '검색 결과 (총 0건):\n' }] } }; },
  });
  const start = await f.req('/api/research/start', { plan: basePlan }, { 'cf-connecting-ip': '198.51.100.10' });
  assert.equal(start.status, 200);
  // Trigger a retrieval that yields after 15ms and retains the single WorkAdmission slot in background.
  const yielded = await f.req('/api/research/retrieve', {
    research_id: start.body.research_id, expected_revision: start.body.revision, client_session: start.body.client_session,
    issue_ids: ['case'], purpose: 'support', tool: 'search_law', arguments: { query: '소득세법' },
  }, { 'cf-connecting-ip': '198.51.100.10' });
  assert.equal(yielded.status, 200);
  assert.equal(yielded.body.pending, true);
  // While background research holds the slot, another actor's MCP tools/list and /api/validate must succeed!
  const listMcp = await f.req('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
    accept: 'application/json, text/event-stream', 'cf-connecting-ip': '198.51.100.11',
  });
  assert.equal(listMcp.status, 200);
  assert.equal(listMcp.body.error, undefined);
  assert.ok(Array.isArray(listMcp.body.result?.tools));
  assert.equal((await f.req('/api/validate', { draft_answer: '테스트 초안', query: '소득세법' }, { 'cf-connecting-ip': '198.51.100.11' })).status, 200);
  gate.resolve();
});

test('S-P1-4: IPv6 addresses aggregate by /64 and depleted global bucket does not pollute actor map', () => {
  const access = new PublicAccess(publicEnv);
  const peer = ip => ({ socket: { remoteAddress: '127.0.0.1' }, get: h => (h === 'cf-connecting-ip' ? ip : undefined) });
  const a1 = access.anonymous(peer('2001:db8:abcd:1234::1'));
  const a2 = access.anonymous(peer('2001:db8:abcd:1234:ffff:ffff:ffff:9999'));
  const b1 = access.anonymous(peer('2001:db8:abcd:5678::1'));
  assert.equal(a1.rateLimitId, a2.rateLimitId, 'same IPv6 /64 must share rateLimitId');
  assert.notEqual(a1.rateLimitId, b1.rateLimitId, 'different IPv6 /64 must stay distinct');

  let now = 0;
  const budgets = new budgetsMod.ResourceBudgets({}, { now: () => now, limits: { requestRpm: 1, actorRequestRpm: 1, maxActors: 2 } });
  budgets.consume({ id: 'u0', kind: 'auth_user' }, 'request');
  // Global bucket is now 0. Rotating attackers must get REQUEST_RATE_LIMIT and NOT fill maxActors!
  for (let i = 1; i <= 5; i++) {
    assert.throws(() => budgets.consume({ id: 'atk-' + i, kind: 'auth_user' }, 'request'), e => e.code === 'REQUEST_RATE_LIMIT');
  }
  now = 60_001;
  // Legitimate new actor must be admitted after global refill instead of hitting RATE_ACTOR_CAPACITY.
  budgets.consume({ id: 'legit', kind: 'auth_user' }, 'request');
});

test('S-P1-5: invalid Bearer flood cannot block anonymous public users; malformed JSON is throttled before usage writes', async t => {
  let usageWrites = 0;
  const usage = {
    registerTools: () => {},
    start: () => () => { usageWrites++; },
    measure: async (_c, _n, op) => op(),
    status: () => ({ enabled: true, healthy: true, failed_writes: 0 }),
  };
  const authGate = Promise.withResolvers();
  t.after(() => authGate.resolve());
  const f = await startApp(t, {
    appOptions: {
      usage,
      resourceOptions: { now: () => 1000, limits: { actorRequestRpm: 2, requestRpm: 100 } },
      authenticate: async req => {
        if (req.get('authorization')) { await authGate.promise; throw new Error('bad'); }
        return new PublicAccess(publicEnv).anonymous(req);
      },
    },
  });
  // Flood 2 slow Bearer requests from IP A; 3rd from same IP must hit 429 BEFORE entering authenticate.
  const slow1 = fetch(f.base + '/api/tools', { headers: { authorization: 'Bearer junk1', 'cf-connecting-ip': '198.51.100.20' } }).catch(() => null);
  const slow2 = fetch(f.base + '/api/tools', { headers: { authorization: 'Bearer junk2', 'cf-connecting-ip': '198.51.100.20' } }).catch(() => null);
  await new Promise(r => setTimeout(r, 20));
  const blockedBearer = await f.req('/api/tools', undefined, { authorization: 'Bearer junk3', 'cf-connecting-ip': '198.51.100.20' }, AbortSignal.timeout(300));
  assert.equal(blockedBearer.status, 429);
  assert.equal(blockedBearer.body.code, 'REQUEST_RATE_LIMIT');
  // Anonymous public user from IP B succeeds immediately without touching authActive!
  const anonOk = await f.req('/api/tools', undefined, { 'cf-connecting-ip': '198.51.100.21' });
  assert.equal(anonOk.status, 200);
  authGate.resolve();
  await Promise.all([slow1, slow2]);

  // Malformed JSON flood from IP C: first 2 recorded (within actorRequestRpm=2), 3rd throttled with 429 and NO extra usage write!
  usageWrites = 0;
  assert.equal((await f.req('/api/validate', '{', { 'cf-connecting-ip': '198.51.100.22' })).status, 400);
  assert.equal((await f.req('/api/validate', '{', { 'cf-connecting-ip': '198.51.100.22' })).status, 400);
  const writesAtLimit = usageWrites;
  assert.equal(writesAtLimit, 2);
  const throttledJson = await f.req('/api/validate', '{', { 'cf-connecting-ip': '198.51.100.22' });
  assert.equal(throttledJson.status, 429);
  assert.equal(throttledJson.body.code, 'REQUEST_RATE_LIMIT');
  assert.equal(usageWrites, writesAtLimit, 'throttled malformed JSON must not write to synchronous SQLite usage store');
});

test('S-P2-1: LOOKUP_RATE_LIMIT does not permanently exhaust automatic research retries', async () => {
  let now = 0;
  const budgets = new budgetsMod.ResourceBudgets({}, { now: () => now, limits: { lookupRpm: 1, actorLookupRpm: 1 } });
  const provider = { callTool: async (name, args) => providerResponse(name, args) };
  const service = new ResearchService(provider, undefined, {
    now: () => now,
    beforeSourceCall: actor => budgets.consume(actor, 'lookup'),
  });
  const actor = { kind: 'anonymous', id: 'anon:r', rateLimitId: 'peer:r' };
  const other = { kind: 'anonymous', id: 'anon:o', rateLimitId: 'peer:o' };
  const s0 = await service.run('start_legal_research', actor, { plan: coveragePlan() });
  // 1st lookup succeeds (anchors law) and spends global lookupRpm=1.
  const anchored = await service.run('research_legal_sources', actor, {
    research_id: s0.research_id, expected_revision: s0.revision, issue_ids: ['case'], purpose: 'timing',
    tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
  });
  assert.equal(anchored.job.status, 'completed');
  // Exhaust global budget as another actor if needed, then run required research -> hits LOOKUP_RATE_LIMIT.
  assert.throws(() => budgets.consume(other, 'lookup'), e => e.code === 'LOOKUP_RATE_LIMIT');
  const limited = await service.run('run_required_legal_research', actor, {
    research_id: s0.research_id, expected_revision: s0.revision, request_id: randomUUID(), max_steps: 1,
  });
  assert.equal(limited.job.status, 'failed');
  assert.equal(limited.job.error_code, 'LOOKUP_RATE_LIMIT');
  assert.ok(!limited.coverage.obligations.some(o => o.retry_exhausted), 'LOOKUP_RATE_LIMIT must not set retry_exhausted');
  assert.equal(limited.retrieval_progress.state, 'waiting_for_retry');
  assert.equal(limited.retrieval_progress.next_step, null);
  // Advance clock past rate window -> next run succeeds!
  now += 61_000;
  const ready = await service.run('get_legal_research', actor, { research_id: s0.research_id });
  assert.ok(ready.retrieval_progress.next_step, 'next_step becomes actionable after the wait');
  const resumed = await service.run('run_required_legal_research', actor, {
    research_id: s0.research_id, expected_revision: s0.revision, request_id: randomUUID(), max_steps: 1,
  });
  assert.equal(resumed.job.status, 'completed');
});

test('Option 3: startup cgroup/RAM auto-tier scales limits cleanly and runtime 85% memory brake sheds heavy work only', async t => {
  assert.equal(typeof budgetsMod.computeCapacityProfile, 'function', 'computeCapacityProfile must be exported');
  const small = budgetsMod.computeCapacityProfile({ TAXLAB_AUTO_CAPACITY: '1' }, { memoryLimitBytes: 640 * 1024 * 1024 });
  const medium = budgetsMod.computeCapacityProfile({ TAXLAB_AUTO_CAPACITY: '1' }, { memoryLimitBytes: 2 * 1024 * 1024 * 1024 });
  const large = budgetsMod.computeCapacityProfile({ TAXLAB_AUTO_CAPACITY: '1' }, { memoryLimitBytes: 8 * 1024 * 1024 * 1024 });
  assert.equal(small.tier, 'small');
  assert.equal(small.maxActive, 3);
  assert.equal(small.researchMaxTotalBytes, 24 * 1024 * 1024);
  assert.equal(medium.tier, 'medium');
  assert.ok(medium.maxActive > small.maxActive && medium.researchMaxTotalBytes > small.researchMaxTotalBytes);
  assert.equal(large.tier, 'large');
  assert.ok(large.maxActive > medium.maxActive && large.researchMaxTotalBytes > medium.researchMaxTotalBytes);
  // Explicit env always overrides auto-tier; default without TAXLAB_AUTO_CAPACITY stays deterministic small.
  const overridden = budgetsMod.computeCapacityProfile({ TAXLAB_AUTO_CAPACITY: '1', TAXLAB_MAX_ACTIVE: '4' }, { memoryLimitBytes: 8 * 1024 * 1024 * 1024 });
  assert.equal(overridden.maxActive, 4);
  const defaultTier = budgetsMod.computeCapacityProfile({}, { memoryLimitBytes: 8 * 1024 * 1024 * 1024 });
  assert.equal(defaultTier.tier, 'small');
  // cgroup v2 readers take precedence over host totalmem when bounded; 'max' falls back to host RAM.
  const cgLimit = budgetsMod.detectMemoryLimitBytes(
    p => (p === '/sys/fs/cgroup/memory.max' ? String(640 * 1024 * 1024) : null),
    () => 8 * 1024 * 1024 * 1024,
  );
  assert.equal(cgLimit, 640 * 1024 * 1024);
  const cgUnbounded = budgetsMod.detectMemoryLimitBytes(
    p => (p === '/sys/fs/cgroup/memory.max' ? 'max' : null),
    () => 8 * 1024 * 1024 * 1024,
  );
  assert.equal(cgUnbounded, 8 * 1024 * 1024 * 1024);
  const cgUsage = budgetsMod.readMemoryUsageBytes(
    p => (p === '/sys/fs/cgroup/memory.current' ? String(550 * 1024 * 1024) : null),
    () => 100 * 1024 * 1024,
  );
  assert.equal(cgUsage, 550 * 1024 * 1024);

  // Runtime memory pressure brake (85% threshold): sheds heavy upstream/research start/retrieve, keeps status/validate/tools/list alive!
  let usedBytes = 500 * 1024 * 1024;
  const limitBytes = 1000 * 1024 * 1024;
  const f = await startApp(t, {
    appOptions: {
      memoryGuard: new budgetsMod.MemoryPressureGuard({
        limitBytes, threshold: 0.85, sampleIntervalMs: 0, readUsage: () => usedBytes,
      }),
    },
  });
  const started = await f.req('/api/research/start', { plan: basePlan }, { 'cf-connecting-ip': '198.51.100.30' });
  assert.equal(started.status, 200);

  // Push memory to 90% (>= 85% brake).
  usedBytes = 900 * 1024 * 1024;
  const h = await f.req('/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.capacity.memory_pressure, true);

  // Heavy paths must return 429 MEMORY_PRESSURE without calling upstream provider.
  const beforeCalls = f.calls.length;
  const blockedAnalyze = await f.req('/api/analyze', { query: '소득세법', tool: 'search_law' }, { 'cf-connecting-ip': '198.51.100.30' });
  assert.equal(blockedAnalyze.status, 429);
  assert.equal(blockedAnalyze.body.code, 'MEMORY_PRESSURE');
  assert.equal(blockedAnalyze.headers.get('retry-after'), '5');

  const blockedStart = await f.req('/api/research/start', { plan: basePlan }, { 'cf-connecting-ip': '198.51.100.31' });
  assert.equal(blockedStart.status, 429);
  assert.equal(blockedStart.body.code, 'MEMORY_PRESSURE');

  const blockedRetrieve = await f.req('/api/research/retrieve', {
    research_id: started.body.research_id, expected_revision: started.body.revision, client_session: started.body.client_session,
    issue_ids: ['case'], purpose: 'support', tool: 'search_law', arguments: { query: '소득세법' },
  }, { 'cf-connecting-ip': '198.51.100.30' });
  assert.equal(blockedRetrieve.status, 429);
  assert.equal(blockedRetrieve.body.code, 'MEMORY_PRESSURE');
  assert.equal(f.calls.length, beforeCalls, 'memory brake must block before upstream provider call');

  // Lightweight & recovery paths MUST still work under memory pressure!
  assert.equal((await f.req('/api/research/status', {
    research_id: started.body.research_id, client_session: started.body.client_session,
  }, { 'cf-connecting-ip': '198.51.100.30' })).status, 200);
  assert.equal((await f.req('/api/validate', { draft_answer: '초안', query: '소득세법' }, { 'cf-connecting-ip': '198.51.100.30' })).status, 200);
  assert.equal((await f.req('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
    accept: 'application/json, text/event-stream', 'cf-connecting-ip': '198.51.100.30',
  })).status, 200);

  // Drop memory back below 85% -> heavy work resumes immediately.
  usedBytes = 600 * 1024 * 1024;
  const resumed = await f.req('/api/analyze', { query: '소득세법', tool: 'search_law' }, { 'cf-connecting-ip': '198.51.100.30' });
  assert.equal(resumed.status, 200);
});
