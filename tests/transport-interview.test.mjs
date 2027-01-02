import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import Ajv2020 from 'ajv/dist/2020.js';
import { createApp } from '../dist/app.js';
import { ServiceError } from '../dist/contracts.js';

const plan = () => ({ query: '합성 공동취득 사례', issues: [
  { id: 'cost', question: '합성 원가 배분', required_fact_ids: ['known', 'payer', 'amount'], required_date_roles: ['sale'] },
  { id: 'timing', question: '합성 시점', required_fact_ids: ['payer'], required_date_roles: ['sale'] },
], facts: [
  { id: 'known', description: '공동 취득 여부', status: 'provided', value: '공동 취득', source: '사용자 진술' },
  { id: 'payer', description: '분담금 실제 부담자', status: 'unknown', value: null, source: '' },
  { id: 'amount', description: '실제 분담금액', status: 'assumed', value: '합성 가정액', source: '임시 가정' },
], event_dates: [{ role: 'sale', value: '2024-09', precision: 'month', basis: 'provided', source: '합성 진술' }] });

async function fixture(t, opts = {}) {
  let calls = 0;
  const law = { releaseVersion: 'fixture', close: async () => {},
    listTools: async () => ({ tools: [{ name: 'search_law', inputSchema: { type: 'object' } }] }),
    callTool: async name => { calls++;
      if (name === 'get_law_text') return { result: { content: [{ type: 'text', text: '법령명: 합성법\n시행일: 20200101\n제1조(합성 원가)\n공동 취득 원가의 부담자, 부담 금액 및 처분 연월일을 확인해야 한다.' }] } };
      await opts.operation?.(); return opts.result ?? { result: { content: [{ type: 'text', text: '합성 본문' }] } }; } };
  const runtime = createApp({ law, authenticate: async req => {
    if (!['Bearer alice', 'Bearer bob'].includes(req.get('authorization'))) throw new ServiceError(401, 'UNAUTHORIZED');
    return { id: req.get('authorization').slice(7), kind: 'auth_user' };
  }, ...opts });
  const server = createServer(runtime.app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await runtime.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); });
  const request = async (path, body, actor = 'alice', extra = {}) => {
    const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(actor ? { authorization: 'Bearer ' + actor } : {}), ...extra,
    }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(4000) });
    const raw = await res.text();
    let bodyResult; try { bodyResult = raw ? JSON.parse(raw) : null; } catch { bodyResult = { non_json: raw.slice(0, 100) }; }
    return { status: res.status, headers: res.headers, body: bodyResult };
  };
  const client = async (actor = 'alice', endpoint = 'mcp') => {
    const c = new Client({ name: 'transport-interview-contract', version: '1' });
    const Transport = endpoint === 'mcp' ? StreamableHTTPClientTransport : SSEClientTransport;
    await c.connect(new Transport(new URL(base + '/' + endpoint), { requestInit: { headers: { authorization: 'Bearer ' + actor } } }), { timeout: 3000 });
    t.after(() => c.close()); return c;
  };
  return { request, client, runtime, base, calls: () => calls };
}
const rpc = (name, args = {}, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const answer = (state, value) => ({ research_id: state.research_id, expected_revision: state.revision,
  expected_state_version: state.state_version, question_id: state.interview.next_question.question_id, answer: value });
const ask = async (f, route, body, actor) => {
  const response = await f.request('/api/research/' + route, body, actor);
  if (response.body?.response_mode === 'summary') {
    const full = await f.request('/api/research/status', { research_id: response.body.research_id, view: 'full' }, actor);
    assert.equal(full.status, 200); response.body = { ...full.body, ...(response.body.job ? { job: response.body.job } : {}) };
  }
  return response;
};
// Fixture law independently states these requirements. Ground them through the public
// API before exercising interview transport; a declaration alone no longer asks a question.
async function ground(f, state) {
  if (!state.evidence.length) state = (await ask(f, 'retrieve', { research_id: state.research_id, expected_revision: state.revision,
    tool: 'get_law_text', arguments: { lawId: 'SYNTHETIC', jo: '제1조' }, issue_ids: state.plan.issues.map(i => i.id), purpose: 'timing' })).body;
  else if (state.evidence[0].revision !== state.revision) state = (await ask(f, 'reuse', { research_id: state.research_id, expected_revision: state.revision,
    evidence_ids: state.evidence.map(e => e.evidence_id), issue_ids: state.plan.issues.map(i => i.id) })).body;
  const e = state.evidence[0], passage = e.passages[0];
  const assessments = state.requirements.filter(r => r.status === 'unresolved').map(r => ({ requirement_id: r.requirement_id,
    status: 'required', reason: '합성 조문에 명시된 판단 요소', basis: { kind: 'source', version: e.document_version,
      citation: { evidence_id: e.evidence_id, passage_id: passage.passage_id, quote: passage.text, relation: 'direct', reason: '합성 조문의 원가 요소' } } }));
  if (assessments.length) state = (await ask(f, 'update', { research_id: state.research_id, expected_revision: state.revision,
    expected_state_version: state.state_version, requirement_assessments: assessments })).body;
  return state;
}
const startGrounded = async (f, p = plan()) => ground(f, (await ask(f, 'start', { plan: p })).body);
const eventually = async predicate => {
  const end = Date.now() + 3000;
  while (!await predicate()) { if (Date.now() > end) assert.fail('bounded condition did not settle'); await new Promise(r => setTimeout(r, 5)); }
};

test('TI-01/02: stateless SDK client, repeated IDs, authentication and legacy SSE share the tool contract', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/mcp', rpc('search_law'), null)).status, 401);
  const client = await f.client(), sse = await f.client('alice', 'sse');
  const names = (await client.listTools()).tools.map(t => t.name).sort();
  assert.ok(names.includes('answer_legal_question'));
  assert.deepEqual((await sse.listTools()).tools.map(t => t.name).sort(), names);
  for (let i = 0; i < 7; i++) {
    const r = await f.request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(r.status, 200); assert.equal(r.headers.get('mcp-session-id'), null);
    assert.ok(r.body.result.tools.length); assert.match(r.headers.get('content-type'), /application\/json/);
  }
  assert.equal((await f.request('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await f.request('/mcp')).status, 405);
  assert.equal((await f.request('/mcp', undefined, null)).status, 401);
  assert.equal((await fetch(f.base + '/mcp', { method: 'DELETE', headers: { authorization: 'Bearer alice' } })).status, 405);
  assert.equal((await f.request('/mcp', rpc('search_law'), 'alice', { origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await f.request('/mcp', rpc('search_law'), 'alice', { 'mcp-protocol-version': 'invalid' })).status, 400);
  assert.equal((await f.request('/mcp', [rpc('search_law')])).status, 400);
  assert.equal(f.calls(), 0);
});

test('MCP accepts explicit disposal history on the timeline and returns it in the plan', async t => {
  const f = await fixture(t), c = await f.client();
  const homes = { query: '다주택 이력과 일시적 2주택', facts: [], event_dates: [],
    issues: [{ id: 'homes', question: '일시적 2주택 여부', required_fact_ids: [], required_date_roles: [] }] };
  const started = await c.callTool({ name: 'start_legal_research', arguments: { plan: homes } });
  const state = started.structuredContent;
  assert.equal(state.interview.next_question.target.id, 'housing_timeline');
  assert.match(state.next_step_guide.profile_note, /other_home_disposals/);
  const result = await c.callTool({ name: 'answer_legal_question', arguments: answer(state, {
    kind: 'fact', value: '종전 주택과 새 주택 외 다른 주택 처분 없음', source: '사용자 진술', other_home_disposals: 'none',
  }) });
  assert.equal(result.isError, undefined);
  const read = await c.callTool({ name: 'get_legal_research', arguments: { research_id: state.research_id, view: 'plan' } });
  const updated = read.structuredContent.plan;
  assert.equal(updated.facts.find(f => f.id === 'housing_timeline').other_home_disposals, 'none');
  assert.ok(!updated.event_dates.some(d => d.role === 'other_homes_disposed'));
});

test('TI-03: SSE and in-flight HTTP share admission; disconnection holds real work until settled', async t => {
  const pending = Promise.withResolvers(); let entered = false;
  t.after(() => pending.resolve());
  const f = await fixture(t, { maxSessions: 1, maxActive: 1, operation: async () => { entered = true; await pending.promise; } });
  const sse = await f.client('alice', 'sse');
  assert.equal((await f.request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 429);
  await sse.close();
  await eventually(async () => (await f.request('/health')).body.mcp_transport.active === 0);
  const abort = new AbortController();
  const operation = fetch(f.base + '/mcp', { method: 'POST', signal: abort.signal,
    headers: { authorization: 'Bearer alice', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(rpc('search_law')) }).catch(() => null);
  await eventually(() => entered);
  assert.equal((await f.request('/mcp', rpc('search_law'), 'bob')).status, 429);
  abort.abort(); await operation;
  assert.equal((await f.request('/api/analyze', { query: '합성' }, 'bob')).status, 429);
  let drained = false; const drain = f.runtime.drain(2000).then(() => { drained = true; });
  await new Promise(r => setTimeout(r, 20)); assert.equal(drained, false);
  assert.equal((await f.request('/mcp', rpc('search_law'))).status, 503);
  pending.resolve(); await drain;
  assert.equal((await f.request('/health')).body.active_requests, 0);
});

test('TI-04: retrieval rate is shared across REST/HTTP/SSE and actor buckets; local questions remain usable', async t => {
  let now = 0;
  const f = await fixture(t, { resourceOptions: { now: () => now, limits: { lookupRpm: 2, actorLookupRpm: 1 } } });
  const state = await startGrounded(f); now = 60_001;
  const sse = await f.client('bob', 'sse');
  assert.equal((await f.request('/api/analyze', { query: '합성' })).status, 200);
  assert.equal((await f.request('/api/analyze', { query: '합성' })).status, 429);
  const denied = await f.request('/mcp', rpc('search_law'));
  assert.equal(denied.body.result.isError, true); assert.match(denied.body.result.content[0].text, /LOOKUP_RATE_LIMIT/);
  assert.equal((await sse.callTool({ name: 'search_law', arguments: {} })).isError, undefined);
  assert.equal((await f.request('/api/analyze', { query: '합성' }, 'bob')).status, 429);
  assert.ok(state.interview.next_question); assert.equal(f.calls(), 3);
  const next = await ask(f, 'answer', answer(state, { kind: 'unknown', reason: '사용자가 모른다고 답함' }));
  assert.equal(next.status, 200); assert.equal(f.calls(), 3);
  now = 120_002;
  assert.equal((await f.request('/api/analyze', { query: '합성' })).status, 200);
});

test('TI-05/06/07: one question, reuse known facts, revision bound answers and conservative evidence invalidation', async t => {
  const f = await fixture(t);
  let state = await startGrounded(f);
  assert.ok(state.interview, 'research start must supply an interview next action');
  assert.equal(state.interview.next_question.target.id, 'payer');
  assert.deepEqual(state.interview.next_question.issue_ids, ['cost', 'timing']);
  assert.equal(state.interview.unresolved_count, 3);
  const input = answer(state, { kind: 'fact', value: '두 사람이 절반씩 부담', source: '현재 사용자 답변' });
  assert.equal((await ask(f, 'answer', input, 'bob')).status, 404);
  assert.equal((await ask(f, 'answer', { ...input, question_id: 'fabricated' })).status, 409);
  assert.equal((await ask(f, 'answer', { ...input, expected_state_version: 99 })).status, 409);
  const good = await ask(f, 'answer', input); assert.equal(good.status, 200);
  state = good.body;
  assert.equal(state.revision, 2); assert.equal(state.plan.facts[1].status, 'provided');
  assert.equal(state.plan.facts[1].source, '현재 사용자 답변');
  state = await ground(f, state);
  assert.equal(state.interview.next_question.target.id, 'amount');
  assert.equal((await ask(f, 'answer', input)).status, 409);
  const expiry = state.expires_at, revision = state.revision;
  state = (await ask(f, 'answer', answer(state, { kind: 'unknown', reason: '영수증이 없어 현재 확인 불가' }))).body;
  assert.equal(state.revision, revision); assert.equal(state.plan.facts[2].status, 'assumed');
  assert.equal(state.interview.next_question.target.id, 'sale');
  const invalid = await ask(f, 'answer', answer(state, { kind: 'date', value: '2024-02-30', precision: 'day', source: '합성' }));
  assert.equal(invalid.status, 400);
  state = (await ask(f, 'answer', answer(state, { kind: 'date', value: '2024-09', precision: 'month', source: '사용자: 월만 확인됨' }))).body;
  state = await ground(f, state);
  assert.equal(state.plan.event_dates[0].precision, 'month');
  assert.equal(state.interview.next_question, null);
  assert.equal(state.interview.next_action, 'conditional_or_withheld');
  assert.equal(state.interview.unresolved_count, 2);
  assert.equal(state.expires_at, expiry); assert.equal(state.legal_verification, 'unverified');
  assert.equal(f.calls(), 1, 'only the initial legal basis is fetched; assessment and answers do not refetch it');
  const updated = await ask(f, 'update', { research_id: state.research_id, expected_revision: state.revision,
    expected_state_version: state.state_version, plan: state.plan });
  assert.equal((await ground(f, updated.body)).interview.next_question.target.id, 'amount');
});

test('TI-06/07: answers reject busy/stale state and retain observation history without replenishing attempts', async t => {
  const pending = Promise.withResolvers(); let entered = false;
  t.after(() => pending.resolve());
  const f = await fixture(t, { operation: async () => { entered = true; await pending.promise; } });
  let state = await startGrounded(f);
  assert.ok(state.interview, 'research start must supply an interview next action');
  const oldAnswer = answer(state, { kind: 'fact', value: '공동 부담', source: '합성 진술' });
  const read = ask(f, 'retrieve', { research_id: state.research_id, expected_revision: state.revision,
    issue_ids: ['cost'], purpose: 'support', tool: 'search_law', arguments: { query: '합성' } });
  await eventually(() => entered);
  assert.equal((await ask(f, 'answer', oldAnswer)).body.code, 'RESEARCH_BUSY');
  pending.resolve(); state = (await read).body;
  assert.equal((await ask(f, 'answer', oldAnswer)).body.code, 'RESEARCH_STATE_CHANGED');
  assert.equal(state.attempts.length, 2);
  assert.equal(state.attempts.at(-1).search.status, 'partial');
  const next = (await ask(f, 'answer', answer(state, oldAnswer.answer))).body;
  assert.deepEqual(next.attempts, state.attempts); assert.equal(next.last_review, null);
  assert.equal(next.remaining_attempts, state.remaining_attempts);
  assert.equal(next.expires_at, state.expires_at);
});

test('TI-09: interview works through a real stateless MCP call and advertised Actions schema', async t => {
  const f = await fixture(t), c = await f.client();
  const started = await c.callTool({ name: 'start_legal_research', arguments: { plan: plan() } });
  const state = await ground(f, (await ask(f, 'status', { research_id: started.structuredContent.research_id })).body);
  const e = state.evidence[0], passage = e.passages[0];
  const necessity = { research_id: state.research_id, expected_revision: state.revision, expected_state_version: state.state_version,
    requirement_assessments: [{ requirement_id: state.requirements[0].requirement_id, status: 'required',
      reason: '합성 조문에 명시된 판단 요소', basis: { kind: 'source', version: e.document_version,
        citation: { evidence_id: e.evidence_id, passage_id: passage.passage_id, quote: passage.text,
          relation: 'direct', reason: '합성 조문의 원가 요소' } } }] };
  const reassessed = await c.callTool({ name: 'update_legal_research', arguments: necessity });
  assert.equal(reassessed.isError, undefined);
  assert.equal(reassessed.structuredContent.state_version, state.state_version);
  assert.equal(reassessed.structuredContent.response_mode, 'summary');
  const result = await c.callTool({ name: 'answer_legal_question', arguments: answer(state, { kind: 'unknown', reason: '합성 미상' }) });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(result.structuredContent.interview.next_question.target.id, 'amount');
  const schema = (await f.request('/openapi.json')).body;
  assert.equal(schema.paths['/api/research/answer'].post.operationId, 'answer_legal_question');
  const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema.paths['/api/research/answer'].post.requestBody.content['application/json'].schema);
  const valid = answer(state, { kind: 'unknown', reason: '합성 미상' });
  assert.equal(validate(valid), true); assert.equal(validate({ ...valid, answer: { kind: 'unknown', reason: '', value: 'forbidden' } }), false);
  const updateSchema = schema.paths['/api/research/update'].post.requestBody.content['application/json'].schema;
  const download = (await f.request('/downloads/chatgpt-actions.json')).body;
  assert.deepEqual(download.paths['/api/research/update'], schema.paths['/api/research/update']);
  const toolSchema = (await c.listTools()).tools.find(t => t.name === 'update_legal_research').inputSchema;
  for (const contract of [updateSchema, toolSchema]) {
    const update = new Ajv2020({ strict: false, validateFormats: false }).compile(contract);
    assert.equal(update(necessity), true, JSON.stringify(update.errors));
    assert.equal(update({ ...necessity, expected_state_version: undefined }), false);
    assert.equal(update({ ...necessity, plan: plan() }), false);
    const replacement = { research_id: state.research_id, expected_revision: state.revision,
      expected_state_version: state.state_version, plan: plan() };
    assert.equal(update(replacement), true);
    assert.equal(update({ ...replacement, expected_state_version: undefined }), false);
  }
  assert.equal(f.calls(), 1);
});

test('SP-07: real MCP and REST promotion agree with both public exclusive-input schemas', async t => {
  const f = await fixture(t), c = await f.client(), p = plan();
  p.scope_review = { mode: 'question', tracks: [
    { id: 'requested', party: '합성', legal_question: '원가', factual_anchor_ids: ['known'], relation: 'requested', blocks_track_ids: [], issue_id: 'cost', lifecycle: 'active' },
    { id: 'notice', party: '합성', legal_question: '별도 효과 안내', factual_anchor_ids: ['known'], relation: 'independent_notice', blocks_track_ids: [], issue_id: null, lifecycle: 'deferred' },
  ] };
  const started = await c.callTool({ name: 'start_legal_research', arguments: { plan: p } }), s = started.structuredContent;
  const good = { research_id: s.research_id, expected_revision: s.revision, expected_state_version: s.state_version,
    scope_promotions: [{ track_id: 'notice', issue_id: 'cost' }] };
  const schema = (await f.request('/openapi.json')).body.paths['/api/research/update'].post.requestBody.content['application/json'].schema;
  const advertised = (await c.listTools()).tools.find(x => x.name === 'update_legal_research').inputSchema;
  for (const contract of [schema, advertised]) {
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(contract);
    assert.equal(validate(good), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...good, expected_state_version: undefined }), false);
    assert.equal(validate({ ...good, plan: p }), false);
    assert.equal(validate({ ...good, requirement_assessments: [{ requirement_id: '00000000-0000-4000-8000-000000000001', status: 'unresolved', reason: '가설' }] }), false);
    assert.equal(validate({ ...good, scope_promotions: [{ ...good.scope_promotions[0], legal_question: '다른 질문' }] }), false);
  }
  assert.equal((await ask(f, 'update', { ...good, plan: p })).status, 400);
  const result = await c.callTool({ name: 'update_legal_research', arguments: good });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.revision, s.revision);
  assert.equal(result.structuredContent.state_version, s.state_version + 1);
  const state = (await ask(f, 'status', { research_id: s.research_id })).body;
  assert.equal(state.plan.scope_review.tracks[1].lifecycle, 'active');
  assert.equal((await ask(f, 'update', good)).body.code, 'RESEARCH_STATE_CHANGED');
  const legacyPlan = { research_id: s.research_id, expected_revision: s.revision, plan: p };
  const missing = await ask(f, 'update', legacyPlan);
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, 'INVALID_INPUT');
  assert.deepEqual(missing.body.fields, ['expected_state_version']);
  const mcpMissing = await c.callTool({ name: 'update_legal_research', arguments: legacyPlan });
  assert.equal(mcpMissing.isError, true);
  assert.equal(JSON.parse(mcpMissing.content[0].text).code, 'INVALID_INPUT');
  const stalePlan = { ...legacyPlan, expected_state_version: s.state_version };
  const restStale = await ask(f, 'update', stalePlan);
  assert.equal(restStale.status, 409);
  assert.equal(restStale.body.code, 'RESEARCH_STATE_CHANGED');
  const mcpStale = await c.callTool({ name: 'update_legal_research', arguments: stalePlan });
  assert.equal(mcpStale.isError, true);
  assert.equal(JSON.parse(mcpStale.content[0].text).code, 'RESEARCH_STATE_CHANGED');
  const current = (await ask(f, 'status', { research_id: s.research_id })).body;
  assert.equal(current.plan.scope_review.tracks[1].lifecycle, 'active');
  assert.equal(current.state_version, state.state_version);
  const saved = await ask(f, 'update', { ...stalePlan, expected_state_version: current.state_version, plan: current.plan });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.revision, s.revision + 1);
  const second = (await ask(f, 'start', { plan: p })).body;
  assert.equal((await ask(f, 'update', { ...good, research_id: second.research_id, expected_state_version: second.state_version })).status, 200);
  assert.equal(f.calls(), 0);
});

test('TI-04A: initialization/unknown requests use bounded ingress tokens and expired actor buckets recover', async t => {
  let now = 0;
  const f = await fixture(t, { resourceOptions: { now: () => now, limits: { requestRpm: 3, actorRequestRpm: 2, maxActors: 1 } } });
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  assert.equal((await f.request('/mcp', list)).status, 200);
  assert.equal((await f.request('/mcp', list)).status, 200);
  const limited = await f.request('/mcp', list);
  assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '5');
  assert.equal((await f.request('/mcp', list, 'bob')).status, 429);
  now = 60_001;
  assert.equal((await f.request('/mcp', list, 'bob')).status, 200);
  assert.equal(f.calls(), 0);
});

test('TI-02/03: same request IDs cannot mix actors; research survives transport changes; per-actor leases stay finite', async t => {
  const f = await fixture(t);
  const a = (await ask(f, 'start', { plan: plan() })).body;
  const b = (await ask(f, 'start', { plan: { ...plan(), query: '다른 합성 사건' } }, 'bob')).body;
  const [ra, rb, foreign] = await Promise.all([
    f.request('/mcp', rpc('get_legal_research', { research_id: a.research_id, view: 'plan' }, 17)),
    f.request('/mcp', rpc('get_legal_research', { research_id: b.research_id, view: 'plan' }, 17), 'bob'),
    f.request('/mcp', rpc('get_legal_research', { research_id: a.research_id, view: 'plan' }, 17), 'bob'),
  ]);
  for (const response of [ra, rb, foreign]) assert.equal(response.status, 200);
  assert.equal(ra.body.result.structuredContent.plan.query, '합성 공동취득 사례');
  assert.equal(rb.body.result.structuredContent.plan.query, '다른 합성 사건');
  assert.equal(foreign.body.result.isError, true); assert.match(foreign.body.result.content[0].text, /RESEARCH_NOT_FOUND/);
  const sessions = [];
  for (let i = 0; i < 5; i++) sessions.push(await f.client('alice', 'sse'));
  assert.equal((await f.request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 429);
  assert.equal((await f.request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'bob')).status, 200);
  const state = await sessions[0].callTool({ name: 'get_legal_research', arguments: { research_id: a.research_id } });
  assert.equal(state.structuredContent.research_id, a.research_id);
});

test('TI-03: authentication finishing after drain never enters the new transport', async t => {
  const gate = Promise.withResolvers(); let entered = false;
  t.after(() => gate.resolve());
  const f = await fixture(t, { authenticate: async () => { entered = true; await gate.promise; return { id: 'alice', kind: 'auth_user' }; } });
  const call = f.request('/mcp', rpc('search_law'));
  await eventually(() => entered);
  let complete = false; const drained = f.runtime.drain(2000).then(() => { complete = true; });
  await new Promise(r => setTimeout(r, 20)); assert.equal(complete, false);
  gate.resolve(); assert.equal((await call).status, 503); await drained;
  assert.equal(f.calls(), 0);
});

test('TI-07: storage rejection is atomic and repeated reads keep the same pending question', async t => {
  // The trusted profile can ask without a source lookup. The fixture cap includes
  // its new provenance records and reserved review slot, leaving <1KiB for answers.
  const f = await fixture(t, { researchOptions: { limits: { maxSessionBytes: 7000 } } });
  const p = { query: 'synthetic', issues: [{ id: 'x', question: 'synthetic', profile: 'temporary_two_homes', required_fact_ids: [], required_date_roles: [] }],
    facts: [], event_dates: [] };
  const created = await ask(f, 'start', { plan: p }); assert.equal(created.status, 200);
  const initial = created.body; assert.ok(initial.interview);
  for (const value of [{ kind: 'fact', value: 'X'.repeat(2000), source: '합성 사용자 입력' }, { kind: 'unknown', reason: 'X'.repeat(1000) }]) {
    const failed = await ask(f, 'answer', answer(initial, value));
    assert.equal(failed.status, 429); assert.equal(failed.body.code, 'RESEARCH_CAPACITY');
    const stored = (await ask(f, 'status', { research_id: initial.research_id })).body;
    assert.equal(stored.state_version, initial.state_version);
    assert.deepEqual(stored.plan, initial.plan); assert.deepEqual(stored.interview, initial.interview);
  }
});

test('TI-03: total response timeout releases transport but still accounts for unfinished provider work', async t => {
  const gate = Promise.withResolvers(); let entered = false;
  t.after(() => gate.resolve());
  const f = await fixture(t, { maxActive: 1, resourceOptions: { limits: { responseMs: 70 } },
    operation: async () => { entered = true; await gate.promise; } });
  const request = f.request('/mcp', rpc('search_law')).catch(() => null);
  await eventually(() => entered); await request;
  const health = (await f.request('/health')).body;
  assert.equal(health.mcp_transport.active, 0);
  assert.equal(health.active_requests, 1);
  assert.equal((await f.request('/api/analyze', { query: '합성' }, 'bob')).status, 429);
  gate.resolve(); await eventually(async () => (await f.request('/health')).body.active_requests === 0);
  assert.equal((await f.request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 200);
});

test('TI-04: invalid operator settings are rejected; explicit zero is limited to lookup RPM', async () => {
  for (const name of ['TAXLAB_MAX_ACTIVE', 'TAXLAB_MAX_TRANSPORTS', 'TAXLAB_MAX_TRANSPORTS_PER_ACTOR', 'TAXLAB_LOOKUP_RPM', 'TAXLAB_REQUEST_RPM']) {
    for (const value of ['0', '-1', 'Infinity', '1.5', 'bad']) {
      if (name === 'TAXLAB_LOOKUP_RPM' && value === '0') continue;
      let runtime;
      try { assert.throws(() => { runtime = createApp({ env: { [name]: value }, law: { close: async () => {} } }); }, /limit/i); }
      finally { if (runtime) await runtime.close(); }
    }
  }
});

test('TI-05/08: no registered fact gaps does not promise source or legal completeness', async t => {
  const f = await fixture(t), p = plan();
  p.issues[0].required_fact_ids = ['known']; p.issues[1].required_fact_ids = [];
  p.issues.forEach(i => { i.required_date_roles = []; });
  const state = (await ask(f, 'start', { plan: p })).body;
  assert.ok(state.interview);
  assert.equal(state.interview.next_question, null); assert.equal(state.interview.unresolved_count, 0);
  assert.equal(state.interview.next_action, 'research_sources_and_review');
  assert.equal(state.interview.coverage, 'provenance_assessed_registered_requirements');
  assert.equal(state.legal_verification, 'unverified');
  assert.equal(f.calls(), 0);
});

const withheldReview = state => ({ research_id: state.research_id, expected_revision: state.revision, expected_state_version: state.state_version,
  draft_answer: '합성 사건의 결론은 추가 사실과 원문 확인까지 유보합니다.', correction_needed: false,
  analysis: state.plan.issues.map(issue => ({ issue_id: issue.id, conclusion_mode: 'withheld', withholding_reason: '원문과 반론 검토 부족',
    claims: [], counter_evidence: [], unknowns: ['합성 자료 부족'], next_queries: ['관련 원문과 반대 해석 검색'],
    timing: { status: 'unresolved', date_roles: [], reason: '적용 시점 해석 미확인' }, exceptions: { status: 'unresolved', reason: '예외 미검토' } })) });

test('TI-07/08: fact, date and unknown answers invalidate an existing current review; evidence gaps remain', async t => {
  const f = await fixture(t);
  for (const variant of ['fact', 'date', 'unknown']) {
    const p = plan();
    if (variant === 'date') p.issues.forEach(i => { i.required_fact_ids = []; });
    let state = await startGrounded(f, p);
    const reviewed = await ask(f, 'review', withheldReview(state)); assert.equal(reviewed.status, 200);
    state = (await ask(f, 'status', { research_id: state.research_id })).body;
    assert.equal(state.last_review.current, true);
    const value = variant === 'date' ? { kind: 'date', value: '2024-09-01', precision: 'day', source: '합성 사용자 진술' }
      : variant === 'fact' ? { kind: 'fact', value: '합성 공동 부담', source: '합성 사용자 진술' }
      : { kind: 'unknown', reason: '사용자가 확인 불가로 답함' };
    const accepted = await ask(f, 'answer', answer(state, value)); assert.equal(accepted.status, 200);
    const after = (await ask(f, 'status', { research_id: state.research_id })).body;
    assert.equal(after.last_review, null); assert.equal(after.expires_at, state.expires_at);
    assert.equal(after.remaining_attempts, state.remaining_attempts);
    const review = (await ask(f, 'review', withheldReview(after))).body;
    assert.equal(review.status, 'needs_info');
    assert.ok(review.findings.some(i => i.code === 'COUNTER_RESEARCH_REQUIRED'));
    assert.ok(review.findings.some(i => i.code === 'TIMING_REVIEW_REQUIRED'));
    if (variant === 'date') assert.equal(review.interview.next_question, null, 'interpretation gap must not ask for known day again');
  }
});

test('TI-06: concurrent different answers apply once; ignored response recovers through status without replay', async t => {
  const f = await fixture(t), state = await startGrounded(f);
  const first = answer(state, { kind: 'fact', value: '합성 A 답변', source: 'A 진술' });
  const second = answer(state, { kind: 'fact', value: '합성 B 답변', source: 'B 진술' });
  const results = await Promise.all([ask(f, 'answer', first), ask(f, 'answer', second)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  // Do not use the successful response's state to recover; only the next GET-like status call.
  const stored = (await ask(f, 'status', { research_id: state.research_id })).body;
  assert.equal(stored.state_version, state.state_version + 1); assert.equal(stored.revision, 2);
  assert.equal(stored.plan.facts[1].value, results[0].status === 200 ? first.answer.value : second.answer.value);
  const snapshot = structuredClone(stored);
  assert.equal((await ask(f, 'answer', first)).status, 409);
  assert.deepEqual((await ask(f, 'status', { research_id: state.research_id })).body, snapshot);
});

test('TI-04: every source step shares one lookup debit; rejected step is recorded without upstream work', async t => {
  let now = 0, checked = 0;
  const f = await fixture(t, { resourceOptions: { now: () => now, limits: { lookupRpm: 1, actorLookupRpm: 1 } },
    sources: { check: async () => { checked++; return {}; }, close: async () => {} } });
  const state = (await ask(f, 'start', { plan: plan() })).body;
  const read = { research_id: state.research_id, expected_revision: state.revision,
    issue_ids: ['cost'], purpose: 'support', tool: 'search_law', arguments: { query: '합성' } };
  assert.equal((await ask(f, 'retrieve', read)).status, 200); assert.equal(f.calls(), 1, 'one allowed call must not be double charged');
  const rejected = await ask(f, 'retrieve', read);
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.job.status, 'failed');
  assert.equal(rejected.body.attempts.at(-1).error_code, 'LOOKUP_RATE_LIMIT');
  assert.equal(rejected.body.pending, false);
  assert.equal((await f.request('/api/sources/check', {})).status, 429);
  const denied = await f.request('/mcp', rpc('check_legal_sources'));
  assert.match(denied.body.result.content[0].text, /LOOKUP_RATE_LIMIT/);
  assert.equal((await ask(f, 'status', { research_id: state.research_id })).body.attempts.length, 2);
  assert.equal(f.calls(), 1); assert.equal(checked, 0);
  now = 60_001;
  assert.equal((await f.request('/api/sources/check', {})).status, 200); assert.equal(checked, 1);
  assert.equal((await f.request('/api/analyze', { query: '합성' })).status, 429);
});

test('TI-01: oversized wire response is an explicit bounded error and later request can use the slot', async t => {
  const f = await fixture(t, { resourceOptions: { limits: { responseBytes: 1024 } }, result: { result: { content: [{ type: 'text', text: 'X'.repeat(2000) }] } } });
  const large = await f.request('/mcp', rpc('search_law'));
  assert.equal(large.status, 200); assert.equal(large.body.error.message, 'RESPONSE_TOO_LARGE');
  assert.ok(JSON.stringify(large.body).length < 200); assert.equal(large.body.result, undefined);
  const ping = await f.request('/mcp', { jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(ping.body.result, {});
});

test('TI-04A: init, notification and unknown method exhaust the same ingress budget as REST and SSE', async t => {
  const f = await fixture(t, { resourceOptions: { now: () => 0, limits: { requestRpm: 3, actorRequestRpm: 3 } } });
  const init = await f.request('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } });
  assert.equal(init.status, 200); assert.equal(init.body.result.protocolVersion, '2025-11-25');
  assert.equal((await f.request('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const unknown = await f.request('/mcp', { jsonrpc: '2.0', id: 2, method: 'unknown' });
  assert.equal(unknown.body.error.code, -32601);
  assert.equal((await f.request('/api/tools')).status, 429);
  assert.equal((await f.request('/sse')).status, 429);
  assert.equal(f.calls(), 0);
});
