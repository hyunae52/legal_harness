import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { KoreanLawClient, koreanLawOptionsFromEnv } from '../dist/koreanLawClient.js';
import { TaxLawClient, LegalRetrievalClient, FOLDED_TAXLAW_TOOLS, normalizeTaxLawResult, taxLawOptionsFromEnv, taxLawTools } from '../dist/taxLawClient.js';
import { createApp } from '../dist/app.js';
import { adaptResearchEvidence } from '../dist/researchEvidence.js';

const fixturePath = fileURLToPath(new URL('./fixtures/taxlaw-mcp-server.mjs', import.meta.url));
const response = (label, data) => ({ isError: false, content: [{ type: 'text', text: `[${label}]\n${JSON.stringify(data)}` }], structuredContent: { result: `[${label}]\n${JSON.stringify(data)}` } });
function fixture(t, changes = {}) {
  const managed = new KoreanLawClient({ server: { command: process.execPath, args: [fixturePath], env: {}, cwd: dirname(fixturePath) },
    credentialPolicy: 'none', providerName: 'korean-taxlaw', releaseVersion: '2.0.0', connectTimeoutMs: 3000, requestTimeoutMs: 3000, maxConcurrentCalls: 2, ...changes });
  const client = new TaxLawClient(managed);
  t.after(() => client.close());
  return { managed, client };
}

test('pinned lookup schema exposes duplicate-number context', () => {
  const lookup = taxLawTools.find(tool => tool.name === 'lookup_tax_document');
  assert.ok(lookup.inputSchema.properties.context_query);
  assert.equal(lookup.inputSchema.additionalProperties, false);
});

test('official search schemas expose date basis and maintenance within the supported tool set', () => {
  assert.equal(taxLawTools.length, 12);
  const interpretations = taxLawTools.find(tool => tool.name === 'search_tax_interpretations');
  assert.ok(interpretations.inputSchema.properties.type.enum.includes('maintenance'));
  assert.deepEqual(interpretations.inputSchema.properties.date_basis.enum, ['production', 'posted']);
  assert.ok(taxLawTools.every(tool => tool.name !== 'harness_verify_taxlaw_search'));
});

test('only OLTA list searches receive a default limit', async () => {
  const forwarded = [];
  const client = new TaxLawClient({ callTool: async (_name, args) => {
    forwarded.push({ ...args });
    return { result: response('OK', { total: 0, items: [] }) };
  } });
  const query = { query: 'fixture' };
  await client.callTool('search_local_tax_interpretations', query);
  await client.callTool('search_local_tax_decisions', query);
  await client.callTool('search_local_tax_decisions', { ...query, limit: 5 });
  await client.callTool('search_local_tax_interpretations', { document_number: 'fixture-document' });
  await client.callTool('search_local_tax_decisions', { ...query, case_number: 'fixture-case' });
  await client.callTool('search_local_tax_interpretations', { document_number: 'fixture-document', limit: 5 });
  await client.callTool('lookup_local_tax_document', { document_number: 'fixture-document' });
  await client.callTool('search_tax_interpretations', query);
  assert.deepEqual(forwarded, [
    { ...query, limit: 10 },
    { ...query, limit: 10 },
    { ...query, limit: 5 },
    { document_number: 'fixture-document' },
    { ...query, case_number: 'fixture-case' },
    { document_number: 'fixture-document', limit: 5 },
    { document_number: 'fixture-document' },
    query,
  ]);
  assert.equal(Object.hasOwn(query, 'limit'), false);
});

test('NTS application failures cannot become successful retrievals even when MCP isError is false', () => {
  for (const [code, status] of Object.entries({ NOT_FOUND: 404, DETAIL_NOT_AVAILABLE: 502, UPSTREAM_ERROR: 502, PARSE_ERROR: 502, RATE_LIMITED: 429, INVALID_INPUT: 400, AMBIGUOUS_DOCUMENT_NUMBER: 409, LOOKUP_INCOMPLETE: 502, TIMEOUT: 504 })) {
    assert.throws(() => normalizeTaxLawResult(response(code, { ok: false, error: { code, message: 'source result' } })), error =>
      error.code === 'MCP_TOOL_ERROR' && error.status === status && error.result.isError && error.result.structuredContent.error.code === code);
  }
  for (const value of [response('OK', { ok: false }), response('UNKNOWN', {}), response('NOT_FOUND', { ok: false, error: { code: 'UPSTREAM_ERROR', message: 'wrong' } }), { content: [{ type: 'text', text: 'not JSON' }] }]) {
    assert.throws(() => normalizeTaxLawResult(value), e => e.code === 'TAXLAW_INVALID_RESPONSE');
  }
  const empty = normalizeTaxLawResult(response('OK', { total: 0, items: [] }));
  assert.equal(empty.isError, false); assert.equal(empty.structuredContent.total, 0);
});

test('incomplete candidate lookup preserves the source guardrail and pagination evidence', () => {
  const payload = { ok: false, error: { code: 'LOOKUP_INCOMPLETE', message: 'Candidate search is incomplete.',
    detail: { query: 'fixture-number', pagesChecked: 10, total: 301 } },
    guardrail: 'Do not assert uniqueness or absence; select a source document ID.' };
  assert.throws(() => normalizeTaxLawResult(response('LOOKUP_INCOMPLETE', payload)), error => {
    assert.equal(error.code, 'MCP_TOOL_ERROR');
    assert.equal(error.status, 502);
    assert.equal(error.result.isError, true);
    assert.deepEqual(error.result.structuredContent, payload);
    return true;
  });
});

test('real tax-law child uses no OC key, preserves structured facts and survives source errors', async t => {
  const { client } = fixture(t);
  const first = await client.callTool('lookup_tax_document', { document_number: '서면-2020-부동산-4503' });
  assert.equal(first.result.structuredContent.document.answer, 'fixture answer');
  assert.equal(first.result.structuredContent.fixture.law_oc, false);
  assert.equal(first.result.structuredContent.fixture.secret, false);
  await assert.rejects(client.callTool('lookup_tax_document', { document_number: '__missing__' }), e => e.status === 404);
  await assert.rejects(client.callTool('lookup_tax_document', { document_number: '__offline__' }), e => e.status === 502);
  const next = await client.callTool('lookup_tax_document', { document_number: '다음 조회' });
  assert.equal(first.result.structuredContent.fixture.pid, next.result.structuredContent.fixture.pid);
});

test('duplicate document numbers require context and preserve candidates for the caller', async t => {
  const { client } = fixture(t);
  await assert.rejects(client.callTool('lookup_tax_document', { document_number: '__ambiguous__' }), error =>
    error.status === 409
      && error.result.structuredContent.error.code === 'AMBIGUOUS_DOCUMENT_NUMBER'
      && error.result.structuredContent.error.detail.candidates.length === 2);
  const selected = await client.callTool('lookup_tax_document', {
    document_number: '__ambiguous__', context_query: '퇴직금',
  });
  assert.equal(selected.result.structuredContent.fixture.args.context_query, '퇴직금');
});

test('tax-law hangs retire the actual child and recover without affecting the statute provider', async t => {
  const { managed, client } = fixture(t, { requestTimeoutMs: 100 });
  await managed.listTools();
  const first = await client.callTool('lookup_tax_document', { document_number: 'first' });
  const oldPid = first.result.structuredContent.fixture.pid;
  await assert.rejects(client.callTool('lookup_tax_document', { document_number: '__hang__' }), e => e.code === 'MCP_TIMEOUT');
  assert.throws(() => process.kill(oldPid, 0), { code: 'ESRCH' });
  await managed.listTools();
  assert.notEqual((await client.callTool('lookup_tax_document', { document_number: 'again' })).result.structuredContent.fixture.pid, oldPid);
});

test('a found lookup without a body cannot be reported as a successful full-text read', async t => {
  const { client } = fixture(t);
  for (const [name, args] of [
    ['lookup_tax_document', { document_number: '__body_missing__' }],
    ['search_tax_interpretations', { document_number: '__body_missing__' }],
    ['search_tax_decisions', { case_number: '__body_missing__' }],
  ]) await assert.rejects(client.callTool(name, args), e =>
    e.status === 502 && e.result.structuredContent.error.code === 'DETAIL_NOT_AVAILABLE');
  const metadata = await client.callTool('lookup_tax_document', { document_number: '__body_missing__', include_full_text: false });
  assert.equal(metadata.result._meta['legal-harness/taxlaw'].body_scope, 'unavailable');
  assert.equal(metadata.result._meta['legal-harness/taxlaw'].completeness, 'unverified');
});

test('NTS body metadata, outcome events and research evidence agree for partial and full decisions', async () => {
  const args = { ntst_dcm_id: '123456789012345678' };
  const document = { ntstDcmId: args.ntst_dcm_id, productionDate: '2025-01-01', preamble: '합성 서두', issue: '합성 쟁점' };
  const events = [];
  const tax = new TaxLawClient({ callTool: async () => ({ result: response('OK', { document }) }) });
  const client = new LegalRetrievalClient({}, tax, undefined, { enabled: true, record: event => events.push(event) });
  for (const full of [false, true]) {
    if (full) document.reasoning = '합성 판단 이유';
    const reply = await client.callTool('get_tax_document', args);
    const evidence = adaptResearchEvidence('get_tax_document', args, reply);
    assert.equal(evidence.body_scope, full ? 'body_returned' : 'partial');
    assert.equal(reply.result._meta['legal-harness/taxlaw'].body_scope, full ? 'provided' : 'partial');
    assert.equal(events.at(-1).outcome, full ? 'found' : 'partial');
  }
  for (const [tool, selected] of [
    ['get_tax_document', { ...args, sections: ['reasoning'] }],
    ['search_tax_interpretations', { document_number: 'fixture', brief: true }],
  ]) {
    const reply = await client.callTool(tool, selected);
    assert.equal(reply.result._meta['legal-harness/taxlaw'].body_scope, 'partial');
    assert.equal(adaptResearchEvidence(tool, selected, reply).body_scope, 'partial');
  }
});

test('provider routing never treats a MOLEG serial number as an NTS document ID', async t => {
  const { client } = fixture(t);
  let statuteCalls = 0;
  const law = { releaseVersion: '4.13.0', listTools: async () => ({ tools: [{ name: 'search_law' }] }), callTool: async () => { statuteCalls++; return 'law result'; }, close: async () => {} };
  const all = new LegalRetrievalClient(law, client);
  assert.equal((await all.listTools()).tools.length, 8);
  await assert.rejects(all.callTool('get_decision_text', { domain: 'nts', id: '212174' }), e => e.status === 400 && JSON.stringify(e.result).includes('NTS_ID_REQUIRED'));
  const doc = await all.callTool('get_decision_text', { domain: 'nts', id: '010000000000575140' });
  assert.equal(doc.result.structuredContent.document.ntstDcmId, '010000000000575140');
  assert.equal(await all.callTool('search_law', { query: '상법' }), 'law result');
  assert.equal(statuteCalls, 1);
  await assert.rejects(new LegalRetrievalClient(law).callTool('lookup_tax_document', {}), e => e.code === 'TAXLAW_NOT_CONFIGURED');
});

test('release selection pins version and commit and does not inherit application credentials', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'taxlaw-config-'));
  t.after(async () => { const target = await realpath(directory); assert.equal(dirname(target), await realpath(tmpdir())); assert.ok(basename(target).startsWith('taxlaw-config-')); await rm(target, { recursive: true, force: true }); });
  const manifest = join(directory, 'active.json');
  const pin = JSON.parse(await readFile(new URL('../upstreams/korean-taxlaw-mcp.json', import.meta.url), 'utf8'));
  const data = { version: pin.version, commit: pin.commit, python: process.execPath, cwd: directory };
  await writeFile(manifest, JSON.stringify(data));
  const options = taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest, LAW_OC: 'secret', SUPABASE_SERVICE_ROLE_KEY: 'secret', GITHUB_TOKEN: 'secret', PYTHONPATH: 'bad' });
  assert.equal(options.credentialPolicy, 'none');
  assert.equal(options.maxConcurrentCalls, 2);
  assert.equal(options.server.env.TAXLAW_TIMEOUT_MS, '12000');
  assert.equal(options.server.env.TAXLAW_RETRIES, '1');
  const longer = taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest,
    TAXLAW_HTTP_TIMEOUT_MS: '45000', TAXLAW_HTTP_RETRIES: '0' });
  assert.equal(longer.server.env.TAXLAW_TIMEOUT_MS, '45000');
  assert.equal(longer.server.env.TAXLAW_RETRIES, '0');
  assert.equal(longer.requestTimeoutMs, 60_000);
  for (const value of ['0', '99', '55001', '-1', '1.5', 'Infinity', '', 'bad']) {
    assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest, TAXLAW_HTTP_TIMEOUT_MS: value }));
  }
  for (const value of ['-1', '2', '0.5', 'Infinity', '', ' 0 ', 'bad']) {
    assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest, TAXLAW_HTTP_RETRIES: value }));
  }
  const tuned = taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest,
    TAXLAW_MCP_MAX_CONCURRENT_CALLS: '100', TAXLAW_RATE_PER_MIN: '6000', TAXLAW_RATE_BURST: '200' });
  assert.equal(tuned.maxConcurrentCalls, 100);
  assert.equal(tuned.server.env.TAXLAW_RATE_PER_MIN, '6000');
  assert.equal(tuned.server.env.TAXLAW_RATE_BURST, '200');
  assert.equal(options.server.env.TAXLAW_HTTP_MAX_CONNECTIONS, '10');
  assert.equal(options.server.env.TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS, '5');
  const unlimited = taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest,
    TAXLAW_HTTP_MAX_CONNECTIONS: '0', TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS: '100' });
  assert.equal(unlimited.server.env.TAXLAW_HTTP_MAX_CONNECTIONS, '0');
  assert.equal(unlimited.server.env.TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS, '100');
  for (const key of ['TAXLAW_HTTP_MAX_CONNECTIONS', 'TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS']) {
    for (const value of ['', ' ', '-1', '1.5', 'Infinity', 'bad']) {
      assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest, [key]: value }), /limit/i);
    }
  }
  assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest,
    TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS: '0' }), /limit/i);
  for (const key of ['TAXLAW_MCP_MAX_CONCURRENT_CALLS', 'TAXLAW_RATE_PER_MIN', 'TAXLAW_RATE_BURST']) {
    for (const value of ['0', '-1', '1.5', 'Infinity', '']) {
      assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest, [key]: value }), /limit/i);
    }
  }
  assert.equal(options.connectTimeoutMs, 60_000);
  assert.equal(options.requestTimeoutMs, 60_000);
  const maxAllowed = taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest, TAXLAW_MCP_CONNECT_TIMEOUT_MS: '60000', TAXLAW_MCP_TIMEOUT_MS: '60000' });
  assert.equal(maxAllowed.connectTimeoutMs, 60_000);
  assert.equal(maxAllowed.requestTimeoutMs, 60_000);
  assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest, TAXLAW_MCP_CONNECT_TIMEOUT_MS: '60001' }));
  assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest, TAXLAW_MCP_TIMEOUT_MS: '60001' }));
  for (const key of ['LAW_OC', 'SUPABASE_SERVICE_ROLE_KEY', 'GITHUB_TOKEN', 'PYTHONPATH']) assert.equal(options.server.env[key], undefined);
  assert.deepEqual(options.server.args, ['-I', '-X', 'utf8', fileURLToPath(new URL('../scripts/taxlaw-search-adapter.py', import.meta.url))]);
  await writeFile(manifest, JSON.stringify({ ...data, commit: '0'.repeat(40) }));
  assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: manifest }));
  assert.throws(() => taxLawOptionsFromEnv({ TAXLAW_MCP_RELEASE_FILE: join(directory, 'missing.json') }));
});

test('authenticated REST and SSE expose NTS tools and actual provider provenance; source failure stays failure', async t => {
  const { client } = fixture(t);
  const law = new KoreanLawClient(koreanLawOptionsFromEnv({ LAW_OC: 'fixture', KOREAN_LAW_MCP_COMMAND: process.execPath,
    KOREAN_LAW_MCP_ARGS: JSON.stringify([fileURLToPath(new URL('./fixtures/law-mcp-server.mjs', import.meta.url))]) }));
  const runtime = createApp({ law: new LegalRetrievalClient(law, client), env: { TAXLAB_API_KEY: 'fixture-test-key' } });
  const server = runtime.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { await runtime.close(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer fixture-test-key', 'Content-Type': 'application/json' };
  const input = { tool: 'search_tax_interpretations', query: '공유물 분할', arguments: { limit: 3 } };
  assert.equal((await fetch(origin + '/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })).status, 401);
  const result = await (await fetch(origin + '/api/analyze', { method: 'POST', headers, body: JSON.stringify(input) })).json();
  assert.equal(result.data.result.structuredContent.fixture.args.query, '공유물 분할');
  assert.equal(result.data.evidence.upstream_name, 'korean-taxlaw');
  assert.equal(result.data.evidence.upstream_version, '2.0.0');
  assert.equal(result.data.evidence.applicability, 'unverified');
  const missing = await fetch(origin + '/api/analyze', { method: 'POST', headers, body: JSON.stringify({ tool: 'lookup_tax_document', query: 'lookup', arguments: { document_number: '__missing__' } }) });
  assert.equal(missing.status, 404); assert.equal((await missing.json()).result.structuredContent.error.code, 'NOT_FOUND');
  const mcp = new Client({ name: 'nts-integration-test', version: '1' });
  t.after(() => mcp.close());
  await mcp.connect(new SSEClientTransport(new URL(origin + '/sse'), { requestInit: { headers } }));
  const listedTools = (await mcp.listTools()).tools;
  const names = listedTools.map(t => t.name);
  for (const tool of taxLawTools) {
    assert.equal(names.includes(tool.name), !FOLDED_TAXLAW_TOOLS.has(tool.name), tool.name);
  }
  for (const [tool, type] of [['search_tax_interpretations', 'curated_issue'], ['search_tax_decisions', 'audit_appeal'], ['search_tax_decisions', 'taxpayer_protection']]) {
    assert.ok(listedTools.find(t => t.name === tool).inputSchema.properties.type.enum.includes(type), `discovery must expose ${type}`);
    const args = { query: 'special fixture', type, limit: 1, ...(type === 'audit_appeal' ? { attachment_status: true } : {}) };
    const special = await mcp.callTool({ name: tool, arguments: args });
    assert.notEqual(special.isError, true);
    assert.equal(special.structuredContent.fixture.args.type, type);
    if (type === 'audit_appeal') assert.equal(special.structuredContent.fixture.args.attachment_status, true);
    const restSpecial = await fetch(origin + '/api/analyze', { method: 'POST', headers,
      body: JSON.stringify({ tool, query: args.query, arguments: args }) });
    assert.equal(restSpecial.status, 200);
    assert.equal((await restSpecial.json()).data.result.structuredContent.fixture.args.type, type);
  }
  const read = await mcp.callTool({ name: 'lookup_tax_document', arguments: { document_number: '서면-2020-부동산-4503' } });
  assert.equal(read.structuredContent.document.question, 'fixture question');
  assert.equal(read._meta['legal-harness/evidence'].upstream_name, 'korean-taxlaw');
  const unavailable = await mcp.callTool({ name: 'lookup_tax_document', arguments: { document_number: '__offline__' } });
  assert.equal(unavailable.isError, true); assert.equal(unavailable.structuredContent.error.code, 'UPSTREAM_ERROR');
  const incomplete = await mcp.callTool({ name: 'lookup_tax_document', arguments: { document_number: '__incomplete__' } });
  assert.equal(incomplete.isError, true);
  assert.equal(incomplete.structuredContent.error.code, 'LOOKUP_INCOMPLETE');
  assert.deepEqual(incomplete.structuredContent.error.detail, { pagesChecked: 10, total: 301 });
  assert.equal(incomplete.structuredContent.guardrail, 'Do not invent a document.');
  const restIncomplete = await fetch(origin + '/api/analyze', { method: 'POST', headers,
    body: JSON.stringify({ tool: 'lookup_tax_document', query: 'lookup', arguments: { document_number: '__incomplete__' } }) });
  assert.equal(restIncomplete.status, 502);
  assert.deepEqual((await restIncomplete.json()).result.structuredContent, incomplete.structuredContent);
});
