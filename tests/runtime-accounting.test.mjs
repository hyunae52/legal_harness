import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../dist/app.js';
import { LawMcpError } from '../dist/koreanLawClient.js';
import { freshSourceClient, SourceVerifier } from '../dist/sourceVerifier.js';
import { outcomeTools } from '../dist/retrievalOutcome.js';
import { UsageStore } from '../dist/usage.js';
import { coverageActor, providerResponse } from './fixtures/authority-provider.mjs';

function memoryMeter() {
  const rows = [];
  return { rows, registerTools() {}, status: () => ({}), measure: UsageStore.prototype.measure,
    start(scope, tool) { return (success, code) => rows.push({ scope, tool, success, code }); } };
}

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
