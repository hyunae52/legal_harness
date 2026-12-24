import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { KoreanLawClient, LawMcpError } from '../dist/koreanLawClient.js';
import { LegalRetrievalClient } from '../dist/taxLawClient.js';
import { classifyRetrieval, OUTCOME_META } from '../dist/retrievalOutcome.js';
import { observeSearch } from '../dist/researchSearch.js';
import { validOutcomeEvent } from '../dist/outcomeStore.js';
import { createApp } from '../dist/app.js';
import { coverageFixture, providerResponse } from './fixtures/authority-provider.mjs';

const installedLawVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).dependencies['korean-law-mcp'];
const provider = { name: 'law', version: '4.15.58' };
const input = { domain: 'precedent', query: 'fixturezero' };
const empty = (marker = true, code = 'NOT_FOUND') => ({ isError: true,
  content: [{ type: 'text', text: `[${code}] 합성 검색 결과` }], _meta: { emptyConfirmed: marker } });
const classify = (args = input, result = empty(), identity = provider, tool = 'search_decisions') =>
  classifyRetrieval(tool, args, identity, result);

test('Law marker: only the reviewed first-page ordinary list can become a confirmed empty result', () => {
  for (const domain of ['precedent', 'interpretation', 'tax_tribunal', 'constitutional', 'admin_appeal', 'appeal_review', 'acr_special']) {
    const args = { ...input, domain }, out = classify(args);
    assert.equal(out.recovered, true, domain); assert.equal(out.result.isError, false);
    assert.equal(out.event.outcome, 'empty_confirmed'); assert.equal(out.event.provider_version, '4.15.58');
    assert.equal(validOutcomeEvent(out.event), true);
    assert.deepEqual(out.result.structuredContent.items, []); assert.equal(out.result.structuredContent.total, 0);
    if (['precedent', 'tax_tribunal'].includes(domain)) {
      const observed = observeSearch('search_decisions', args, { result: out.result });
      assert.equal(observed.status, 'complete'); assert.equal(observed.total, 0); assert.equal(observed.has_more, false);
    }
  }
  for (const options of [{ court: '대법원' }, { search: 'both' }, { search: '2' }])
    assert.equal(classify({ ...input, options }).recovered, true);
  for (const args of [{ ...input, page: 2 }, { ...input, page: '1' }, { ...input, display: 0 },
    { ...input, display: 101 }, { ...input, query: '' }, { ...input, domain: 'nts' },
    { ...input, options: { includeText: true } }, { ...input, options: { caseNumber: '2026두1' } },
    { ...input, options: { ignoredFilter: true } }, { ...input, options: { search: 'invalid' } },
    { ...input, options: [] }, { ...input, domain: 'tax_tribunal', options: { court: '대법원' } },
    { ...input, emptyConfirmed: true }]) assert.equal(classify(args).recovered, false, JSON.stringify(args));
  for (const version of ['4.15.58', '4.15.66', '4.16.0']) {
    const out = classify(input, empty(), { name: 'law', version });
    assert.equal(out.recovered, true, version);
    assert.equal(out.event.provider_version, version);
    assert.equal(validOutcomeEvent(out.event), true, version);
  }
  for (const identity of [{ ...provider, version: '4.15.57' }, { ...provider, version: '5.0.0' }, { ...provider, version: '4.15.66-rc.1' }, { ...provider, version: 'future' }, { name: 'law' }, { name: 'nts', version: '4.15.66' }])
    assert.equal(classify(input, empty(), identity).recovered, false, JSON.stringify(identity));
  assert.equal(validOutcomeEvent({ tool: 'search_decisions', operation: 'list_search', outcome: 'empty_confirmed', provider: 'law', provider_version: '4.15.57', code: 'NOT_FOUND' }), false);
  assert.equal(validOutcomeEvent({ tool: 'search_decisions', operation: 'list_search', outcome: 'empty_confirmed', provider: 'law', provider_version: '5.0.0', code: 'NOT_FOUND' }), false);
  assert.equal(validOutcomeEvent({ tool: 'search_decisions', operation: 'list_search', outcome: 'empty_confirmed', provider: 'nts', provider_version: '4.15.66', code: 'NOT_FOUND' }), false);
  for (const marker of [false, undefined, 'true', 1])
    assert.equal(classify(input, { ...empty(), _meta: { emptyConfirmed: marker } }).recovered, false);
  for (const code of ['REQUEST_TIMEOUT', 'PARSE_ERROR', 'EXTERNAL_API_ERROR', 'RATE_LIMITED'])
    assert.equal(classify(input, empty(true, code)).recovered, false);
  const timedOut = empty();
  assert.equal(classifyRetrieval('search_decisions', input, provider, timedOut,
    new LawMcpError(504, 'MCP_TIMEOUT', 'Offline timeout', timedOut)).recovered, false);
  assert.equal(classify(input, { ...empty(), structuredContent: { total: 1, items: [{ id: 'contradiction' }] } }).recovered, false);
  assert.equal(classify(input, empty(), provider, 'search_law').recovered, false);
  const positive = { content: [{ type: 'text', text: '판례 검색 결과 (총 1건, 1페이지)' }] };
  assert.strictEqual(classify(input, positive).result.content, positive.content);
  assert.equal(observeSearch('search_decisions', input, { result: empty() }).error_code, 'SEARCH_EMPTY_UNPROVED');
});

function realClient(enabled = true, record) {
  const managed = new KoreanLawClient({ server: { command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/law-empty-server.mjs', import.meta.url))], env: {} },
    credentialPolicy: 'none', connectTimeoutMs: 10000, requestTimeoutMs: 10000, maxConcurrentCalls: 2 });
  return new LegalRetrievalClient(managed, undefined, undefined, { enabled, record });
}

test('Law raw HTTP fixtures reach the pinned parser, cold stdio client, REST and MCP classification', async t => {
  const events = [], retrieval = realClient(true, event => events.push(event));
  t.after(() => retrieval.close());
  const cold = await retrieval.callTool('search_decisions', input);
  assert.equal(cold.server.name, 'korean-law'); assert.equal(cold.server.version, installedLawVersion);
  assert.equal(cold.result.isError, false); assert.equal(cold.result._meta[OUTCOME_META].status, 'empty_confirmed');
  const runtime = createApp({ law: retrieval, env: { TAXLAB_API_KEY: 'offline-outcome-key' } });
  const server = runtime.app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer offline-outcome-key', 'Content-Type': 'application/json' };
  const mcp = new Client({ name: 'law-empty-test', version: '1' });
  t.after(async () => { await mcp.close(); await runtime.close(); await new Promise(resolve => server.close(resolve)); });
  await mcp.connect(new SSEClientTransport(new URL(origin + '/sse'), { requestInit: { headers } }));
  const direct = await mcp.callTool({ name: 'search_decisions', arguments: input });
  assert.equal(direct.isError, false); assert.equal(direct._meta[OUTCOME_META].status, 'empty_confirmed');
  const rest = await fetch(origin + '/api/analyze', { method: 'POST', headers,
    body: JSON.stringify({ tool: 'search_decisions', query: input.query, arguments: input }) });
  assert.equal(rest.status, 200); assert.deepEqual((await rest.json()).data.result.structuredContent, direct.structuredContent);
  for (const args of [{ ...input, query: 'fixtureauth' }, { ...input, query: 'fixturemissing' }, { ...input, page: 2 }]) {
    const bad = await mcp.callTool({ name: 'search_decisions', arguments: args });
    assert.equal(bad.isError, true); assert.notEqual(bad._meta?.[OUTCOME_META]?.status, 'empty_confirmed');
    assert.notEqual(observeSearch('search_decisions', args, { result: bad }).status, 'complete');
  }
  assert.equal(events.filter(e => e.outcome === 'empty_confirmed').length, 3);
  const disabled = realClient(false);
  try { await assert.rejects(disabled.callTool('search_decisions', input), e => e instanceof LawMcpError && e.result._meta.emptyConfirmed === true); }
  finally { await disabled.close(); }
});

test('Law confirmed empty uses the existing required-research recipe without widening completion', async () => {
  const real = realClient(), control = coverageFixture();
  const candidate = coverageFixture((name, args) => name === 'search_decisions' ? real.callTool(name, args) : providerResponse(name, args));
  try {
    const reference = await control.finish(await control.law(await control.start()));
    const actual = await candidate.finish(await candidate.law(await candidate.start()));
    assert.deepEqual(candidate.calls, control.calls);
    assert.deepEqual(actual.coverage.obligations.map(o => o.status), reference.coverage.obligations.map(o => o.status));
    assert.ok(actual.attempts.some(a => a.tool === 'search_decisions' && a.status === 'empty'));
    assert.equal(actual.legal_verification, 'unverified');
  } finally { candidate.service.close(); control.service.close(); await real.close(); }
});
