import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../dist/app.js';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { freshSourceClient, SourceVerifier } from '../dist/sourceVerifier.js';
import { outcomeTools, OUTCOME_META } from '../dist/retrievalOutcome.js';
import { meterSourceClient, UsageStore } from '../dist/usage.js';
import { LegalRetrievalClient } from '../dist/taxLawClient.js';
import { coverageActor, providerResponse } from './fixtures/authority-provider.mjs';

function memoryMeter() {
  const rows = [];
  return { rows, registerTools() {}, status: () => ({}), measure: UsageStore.prototype.measure,
    start(scope, tool) { return (success, code) => rows.push({ scope, tool, success, code }); } };
}

test('wrapper outcomes match eligible source labels without recording unknown tool names', async () => {
  const usage = memoryMeter(), events = [];
  const provider = { releaseVersion: '4.15.58', async callTool(name, args) {
    if (args.tool_name === 'unknown_tool') throw new LawMcpError(400, 'MCP_UNKNOWN_TOOL', 'fixture');
    if (args.params?.fail) throw new LawMcpError(504, 'MCP_TIMEOUT', 'fixture');
    return { result: { content: [{ type: 'text', text: name }] } };
  } };
  const client = meterSourceClient(new LegalRetrievalClient(provider, undefined, undefined,
    { enabled: true, record: event => events.push(event) }), usage);
  const run = (tool_name, params = {}) => client.callTool('execute_tool', { tool_name, params });
  const historical = await run('applicable_law');
  assert.equal(historical.result._meta[OUTCOME_META].status, 'unclassified');
  assert.equal(events.length, 0);
  await assert.rejects(run('unknown_tool'), { code: 'MCP_UNKNOWN_TOOL' });
  await assert.rejects(run('applicable_law', { fail: true }), { code: 'MCP_TIMEOUT' });
  await run('legal_research'); // Folded locally before dispatch.
  await run(' get_law_text ');
  await assert.rejects(run('get_law_text', { fail: true }), { code: 'MCP_TIMEOUT' });
  assert.deepEqual(events.map(e => e.tool), ['legal_research', 'get_law_text', 'get_law_text']);
  assert.deepEqual(events.map(e => e.tool), usage.rows.filter(row => outcomeTools.has(row.tool)).map(row => row.tool));
  assert.ok(events.every(e => e.operation === 'compound'));
  assert.equal(events.at(-1).code, 'MCP_TIMEOUT');
});

test('validation failures and folded calls get one outcome per eligible source measurement', async () => {
  const usage = memoryMeter(), events = [], dispatched = [];
  const tax = { async callTool(name, args) {
    dispatched.push(name);
    if (args.fail) throw new LawMcpError(504, 'MCP_TIMEOUT', 'fixture');
    return { result: { content: [] } };
  } };
  const client = meterSourceClient(new LegalRetrievalClient({}, tax, undefined,
    { enabled: true, record: event => events.push(event) }), usage);
  for (const [name, args] of [
    ['get_law_text', { outputPath: 'private' }],
    ['execute_tool', { tool_name: ' get_law_text ', params: 42 }],
    ['execute_tool', { params: {} }],
    ['execute_tool', { tool_name: 'search_tax_forms', params: { outputPath: 'private' } }],
    ['execute_tool', { tool_name: 'search_tax_forms', params: { params: { OUTPUTPATH: 'private' } } }],
    ['execute_tool', { tool_name: 'untrusted_input', params: 42 }],
  ]) await assert.rejects(client.callTool(name, args), { code: 'INVALID_INPUT' });
  assert.deepEqual(dispatched, []);
  assert.equal(events.length, 5);
  assert.ok(events.every(event => event.outcome === 'failed' && event.code === 'INVALID_INPUT'));
  const run = params => client.callTool('execute_tool', { tool_name: 'search_tax_forms', params });
  await run({});
  await assert.rejects(run({ fail: true }), { code: 'MCP_TIMEOUT' });
  assert.deepEqual(dispatched, ['search_tax_forms', 'search_tax_forms']);
  assert.deepEqual(events.map(e => [e.tool, e.code]), usage.rows.filter(row => outcomeTools.has(row.tool))
    .map(row => [row.tool, row.code ?? 'NONE']));
  assert.deepEqual(events.slice(-2).map(e => [e.operation, e.provider]), [['list_search', 'nts'], ['list_search', 'nts']]);
  assert.doesNotMatch(JSON.stringify(events), /private|untrusted_input/);
});

test('stateless MCP delivery cap records one failure without reclassifying the source', async t => {
  const usage = memoryMeter();
  const runtime = createApp({ usage, env: {}, authenticate: async () => coverageActor,
    resourceOptions: { limits: { responseBytes: 1024 } },
    law: { close: async () => {}, listTools: async () => ({ tools: [] }),
      callTool: async () => ({ result: { content: [{ type: 'text', text: 'fixture'.repeat(300) }] } }) } });
  const server = runtime.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await runtime.close();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_law_text', arguments: { lawId: '100', jo: '제1조' } } }),
  });
  assert.equal((await response.json()).error.message, 'RESPONSE_TOO_LARGE');
  assert.deepEqual(usage.rows, [
    { scope: 'source', tool: 'get_law_text', success: true, code: undefined },
    { scope: 'mcp', tool: 'get_law_text', success: false, code: 'RESPONSE_TOO_LARGE' },
  ]);
});

test('fresh reads record matching outcomes, preserving original content and historical labels', async t => {
  const usage = memoryMeter(), events = [];
  const original = providerResponse('get_law_text', { lawId: '100' });
  let fail = false;
  const make = () => ({ releaseVersion: '4.15.58', close: async () => {},
    listTools: async () => ({ tools: [{ name: 'get_law_text' }, { name: 'execute_tool' }] }),
    callTool: async () => {
      if (fail) throw new LawMcpError(504, 'MCP_TIMEOUT', 'synthetic timeout');
      return original;
    } });
  const verifier = new SourceVerifier(() => freshSourceClient(make(), usage, event => {
    events.push(event);
    throw Error('synthetic recording error');
  }));
  t.after(() => verifier.close());
  const request = { law_id: '100', law_name: '소득세법', event_dates: { transfer: '2024-01-01' } };
  const checked = await verifier.check(request);
  assert.equal(checked.source_access, 'available');
  assert.equal(checked.historical_access, 'available');
  assert.deepEqual(checked.current_result, original.result);
  fail = true;
  assert.equal((await verifier.check(request)).source_access, 'unavailable');
  assert.deepEqual(usage.rows.map(row => row.tool), ['get_law_text', 'applicable_law', 'get_law_text']);
  assert.deepEqual(events.map(event => event.tool), usage.rows.filter(row => outcomeTools.has(row.tool)).map(row => row.tool));
  assert.deepEqual(events.map(event => event.code), ['NONE', 'MCP_TIMEOUT']);
});
