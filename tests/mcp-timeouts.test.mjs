import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../dist/app.js';
import { KoreanLawClient, LawMcpError, koreanLawOptionsFromEnv } from '../dist/koreanLawClient.js';
import { LegalRetrievalClient, TaxLawClient } from '../dist/taxLawClient.js';
import { ResourceBudgets } from '../dist/resourceBudgets.js';

const run = promisify(execFile), pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeEnv = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));
const bridgePath = fileURLToPath(new URL('../scripts/hermes-mcp-bridge.mjs', import.meta.url));
async function host(t, law, options = {}) {
  const runtime = createApp({ law, env: { TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: 'offline-timeout-test-secret-for-regressions' }, ...options });
  const server = createServer(runtime.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await runtime.close();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('desktop catalog and doctor survive a provider cold start longer than 20 seconds', { timeout: 40000 }, async t => {
  const law = new KoreanLawClient({ server: { command: process.execPath,
    args: [fileURLToPath(new URL('fixtures/law-mcp-server.mjs', import.meta.url)), '--start-delay=21000'], env: safeEnv },
    connectTimeoutMs: 60000, requestTimeoutMs: 60000, maxConcurrentCalls: 3,
    releaseVersion: '1.0.0', credentialPolicy: 'none' });
  const origin = await host(t, law);
  const env = { ...safeEnv, TAXLAB_SERVER_URL: origin, TAXLAB_ALLOW_LOOPBACK_HTTP: '1' };
  const client = new Client({ name: 'cold-catalog-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bridgePath], env, stderr: 'pipe' });
  transport.stderr?.on('data', () => {});
  t.after(async () => { await client.close(); await transport.close(); });
  await client.connect(transport, { timeout: 10000 });
  const [catalog, doctor] = await Promise.allSettled([
    client.listTools(undefined, { timeout: 30000 }),
    run(process.execPath, [bridgePath, '--doctor'], { env, windowsHide: true, timeout: 30000 }),
  ]);
  assert.equal(catalog.status, 'fulfilled', catalog.reason?.message);
  assert.ok(catalog.value.tools.some(tool => tool.name === 'search_law'));
  assert.equal(doctor.status, 'fulfilled', JSON.stringify({ message: doctor.reason?.message, stdout: doctor.reason?.stdout, stderr: doctor.reason?.stderr, killed: doctor.reason?.killed }));
  assert.equal(JSON.parse(doctor.value.stdout).status, 'ok');
});

const tax = () => new TaxLawClient({ callTool: async () => { throw Error('Unexpected tax lookup'); }, close: async () => {} });
test('HTTP deadline leaves time to send local discover fallback after provider timeout and cleanup', async t => {
  // Scale the real default budgets together; retain a small child-cleanup delay.
  const scale = 120, providerMs = koreanLawOptionsFromEnv({}).requestTimeoutMs / scale;
  const responseMs = new ResourceBudgets({}).limits.responseMs / scale;
  const law = { requestTimeoutMs: providerMs, listTools: async () => ({ tools: [{ name: 'get_annexes', inputSchema: { type: 'object' } }] }),
    callTool: async () => { await pause(providerMs + 25); throw new LawMcpError(504, 'MCP_TIMEOUT', 'Offline timeout fixture'); }, close: async () => {} };
  const retrieval = new LegalRetrievalClient(law, tax());
  await retrieval.listTools();
  const origin = await host(t, retrieval, { resourceOptions: { limits: { responseMs } } });
  const client = new Client({ name: 'fallback-deadline-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
  t.after(() => client.close());
  const result = await client.callTool({ name: 'discover_tools', arguments: { intent: 'search_tax_forms' } }, undefined, { timeout: 2000 });
  assert.equal(result.isError, false);
  const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  assert.match(text, /search_tax_forms/);
  assert.match(text, /upstream_discover_unavailable/);
});

test('a short cold discovery returns local tools and leaves shared startup usable without a late dispatch', async t => {
  const provider = new KoreanLawClient({ server: { command: process.execPath,
    args: [fileURLToPath(new URL('fixtures/law-mcp-server.mjs', import.meta.url)), '--discover', '--start-delay=1200'], env: safeEnv },
    connectTimeoutMs: 5000, requestTimeoutMs: 4000, maxConcurrentCalls: 1, credentialPolicy: 'none' });
  const retrieval = new LegalRetrievalClient(provider, tax());
  const origin = await host(t, retrieval, { resourceOptions: { limits: { responseMs: 750 } } });
  const client = new Client({ name: 'cold-catalog-deadline', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
  t.after(() => client.close());
  const result = await client.callTool({ name: 'discover_tools', arguments: { intent: 'search_tax_forms' } });
  assert.equal(result.structuredContent.upstream_discover_unavailable, true);
  assert.ok(result.structuredContent.folded_tools.some(t => t.name === 'search_tax_forms'));
  await retrieval.listTools();
  const next = await client.callTool({ name: 'discover_tools', arguments: { intent: '행정규칙' } });
  assert.equal(next.structuredContent.callNumber, 1);
  assert.equal(next.structuredContent.args.intent, '행정규칙');
});

test('slow successful catalog still allows fast discovery without any local match', async t => {
  const calls = [];
  const law = { requestTimeoutMs: 500, close: async () => {},
    listTools: async () => {
      await pause(350);
      return { tools: [{ name: 'get_annexes', inputSchema: { type: 'object' } }] };
    },
    callTool: async (name, args, timeoutMs) => {
      calls.push(timeoutMs);
      return { result: { content: [{ type: 'text', text: 'upstream discovery' }] } };
    } };
  const retrieval = new LegalRetrievalClient(law, tax(), undefined, { enabled: true });
  const usage = { registerTools() {}, start: () => () => {}, measure: (_scope, _tool, run) => run() };
  const origin = await host(t, retrieval, { usage, resourceOptions: { limits: { responseMs: 625 } } });
  const client = new Client({ name: 'cold-discovery', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
  t.after(() => client.close());
  const discover = () => client.callTool({ name: 'discover_tools', arguments: { intent: '행정규칙' } });
  assert.match(JSON.stringify((await discover()).content), /upstream discovery/);
  assert.ok(calls[0] > 0 && calls[0] < 250, 'the cold call must account for catalog time and cleanup');
  assert.match(JSON.stringify((await discover()).content), /upstream discovery/);
  assert.equal(calls.length, 2);
  assert.ok(calls[1] > calls[0] && calls[1] <= 625, 'the next request gets its own duration');
});

for (const catalog of ['cold', 'preloaded'])
test(`${catalog} discovery caps a hanging stdio call, retires it and delivers the local match before HTTP closes`, async t => {
  const provider = new KoreanLawClient({ server: { command: process.execPath,
    args: [fileURLToPath(new URL('fixtures/law-mcp-server.mjs', import.meta.url)), '--discover', '--start-delay=350'], env: safeEnv },
    connectTimeoutMs: 5000, requestTimeoutMs: 4000, maxConcurrentCalls: 1, credentialPolicy: 'none' });
  const retrieval = new LegalRetrievalClient(provider, tax());
  const origin = await host(t, retrieval, { resourceOptions: { limits: { responseMs: 2500 } } });
  const client = new Client({ name: catalog + '-hang', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
  t.after(() => client.close());
  if (catalog === 'preloaded') {
    await client.listTools();
    assert.equal(provider.releaseVersion, '1.0.0');
  }
  const result = await client.callTool({ name: 'discover_tools', arguments: { intent: 'search_tax_forms', query: '__hang__' } });
  assert.equal(result.structuredContent.upstream_discover_unavailable, true);
  assert.equal(provider.releaseVersion, undefined, 'a timed-out child must have retired before fallback');
  assert.equal(provider.requestTimeoutMs, 4000, 'a per-call budget does not change the provider configuration');
  const next = await client.callTool({ name: 'discover_tools', arguments: { intent: '행정규칙' } });
  assert.equal(next.structuredContent.args.intent, '행정규칙');
  assert.equal(provider.releaseVersion, '1.0.0');
});

test('a raw provider receives a relative HTTP budget for discovery only', async t => {
  const calls = [];
  const origin = await host(t, { listTools: async () => ({ tools: [] }), close: async () => {},
    callTool: async (name, args, timeoutMs) => {
      calls.push([name, timeoutMs]);
      return { result: { content: [{ type: 'text', text: 'fixture' }] } };
    } }, { resourceOptions: { limits: { responseMs: 625 } } });
  const client = new Client({ name: 'direct-discovery', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
  t.after(() => client.close());
  await client.callTool({ name: 'discover_tools', arguments: { intent: '행정규칙' } });
  await client.callTool({ name: 'search_law', arguments: { query: '민법' } });
  assert.ok(calls[0][1] > 0 && calls[0][1] <= 625);
  assert.deepEqual(calls[1], ['search_law', undefined]);
});

test('discovery budgets reserve cleanup time without skipping usable long or short requests', async () => {
  const calls = [];
  const make = () => new LegalRetrievalClient({
    listTools: async () => ({ tools: [{ name: 'get_annexes', inputSchema: { type: 'object' } }] }),
    callTool: async (_name, _args, timeoutMs) => {
      calls.push(timeoutMs);
      return { result: { content: [{ type: 'text', text: 'success' }] } };
    },
  }, tax());
  const duration = new ResourceBudgets({ TAXLAB_MCP_RESPONSE_MS: '62000' }).limits.responseMs;
  await make().callTool('discover_tools', { intent: '행정규칙' }, duration);
  assert.ok(calls[0] > 55_000 && calls[0] <= 57_000);
  const warm = make();
  await warm.listTools();
  await warm.callTool('discover_tools', { intent: '행정규칙' }, 2500);
  assert.ok(calls[1] > 0 && calls[1] <= 2000);
  const exhausted = await make().callTool('discover_tools', { intent: 'search_tax_forms' }, 0);
  assert.equal(exhausted.result.structuredContent.upstream_discover_unavailable, true);
  await assert.rejects(make().callTool('discover_tools', { intent: '행정규칙' }, 0), { code: 'MCP_TIMEOUT' });
  assert.equal(calls.length, 2);
});

test('cold discover does not spend a second provider timeout after catalog failure', async () => {
  let lists = 0, calls = 0;
  const unavailable = new LawMcpError(503, 'MCP_UNAVAILABLE', 'Offline catalog fixture');
  const law = { listTools: async () => { lists++; throw unavailable; },
    callTool: async () => { calls++; throw unavailable; }, close: async () => {} };
  const retrieval = new LegalRetrievalClient(law, tax());
  const local = await retrieval.callTool('discover_tools', { intent: 'search_tax_forms' });
  assert.equal(local.result.structuredContent.upstream_discover_unavailable, true);
  assert.equal(lists, 1);
  assert.equal(calls, 0);
  await assert.rejects(retrieval.callTool('discover_tools', { intent: 'unmatched fixture' }), error => error === unavailable);
  assert.equal(lists, 2);
  assert.equal(calls, 0);
});

for (const [status, code] of [[503, 'MCP_UNAVAILABLE'], [504, 'MCP_TIMEOUT'], [502, 'MCP_CONNECTION_ERROR']])
test(`a failed cold law catalog leaves usable tools visible until discovery recovers (${code})`, async t => {
  let cold = true;
  const unavailable = new LawMcpError(status, code, 'Offline law fixture');
  const law = {
    listTools: async () => {
      if (cold) throw unavailable;
      return { tools: [{ name: 'get_law_text', inputSchema: { type: 'object' } }] };
    },
    callTool: async () => { throw unavailable; }, close: async () => {},
  };
  const taxlaw = new TaxLawClient({
    callTool: async () => ({ result: { content: [{ type: 'text', text: '[OK]\n{"document":{"answer":"fixture answer"}}' }] } }),
    close: async () => {},
  });
  const origin = await host(t, new LegalRetrievalClient(law, taxlaw));
  const mcp = new Client({ name: 'partial-catalog', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp')));
  t.after(() => mcp.close());

  const partial = await mcp.listTools();
  const catalogKey = 'legal-harness/catalog';
  const metadata = { status: 'partial', unavailable: ['law'], code };
  assert.deepEqual(partial._meta[catalogKey], metadata);
  const names = partial.tools.map(tool => tool.name);
  assert.ok(names.includes('get_tax_document') && names.includes('start_legal_research'));
  assert.ok(!names.includes('get_law_text'));
  const decisions = partial.tools.find(tool => tool.name === 'search_tax_decisions');
  assert.ok(decisions.description.length <= 160);
  assert.equal(decisions.inputSchema.properties.query.type, 'string');
  assert.equal('anyOf' in decisions.inputSchema.properties.query, false);
  const rest = await fetch(origin + '/api/tools');
  assert.equal(rest.status, 200);
  assert.deepEqual((await rest.json()).data._meta[catalogKey], metadata);
  const result = await mcp.callTool({ name: 'get_tax_document', arguments: { ntst_dcm_id: '123456789012345678' } });
  assert.equal(result.structuredContent.document.answer, 'fixture answer');
  const missing = await mcp.callTool({ name: 'get_law_text', arguments: { lawId: '001586' } });
  assert.equal(missing.isError, true);
  assert.ok(missing.content[0].text.includes(code));

  cold = false;
  const full = await mcp.listTools();
  assert.equal(full._meta?.[catalogKey], undefined);
  assert.ok(full.tools.some(tool => tool.name === 'get_law_text'));
  assert.deepEqual(partial.tools, full.tools.filter(tool => tool.name !== 'get_law_text'));
});
