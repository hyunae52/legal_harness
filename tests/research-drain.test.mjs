import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../dist/app.js';
import { coverageActor, coveragePlan, providerResponse } from './fixtures/authority-provider.mjs';

for (const transport of ['REST', 'MCP']) {
  test(`${transport}: deployment and shutdown see research that has returned pending`, async t => {
    const release = Promise.withResolvers();
    let providerActive = false, providerClosed = false;
    const runtime = createApp({
      law: {
        close: async () => { providerClosed = true; },
        listTools: async () => ({ tools: [] }),
        callTool: async (tool, args) => {
          providerActive = true;
          try {
            await release.promise;
            if (transport === 'MCP') throw Error('Synthetic provider failure');
            return providerResponse(tool, args);
          } finally { providerActive = false; }
        },
      },
      authenticate: async () => coverageActor,
      env: {}, maxActive: 1,
      resourceOptions: { limits: { responseMs: 1100 } },
    });
    const server = runtime.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const mcp = transport === 'MCP' ? new Client({ name: 'research-drain-test', version: '1' }) : undefined;
    t.after(async () => {
      release.resolve();
      await mcp?.close();
      await runtime.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    if (mcp) await mcp.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')), { timeout: 2500 });
    const request = async (route, tool, args) => {
      if (mcp) {
        const result = await mcp.callTool({ name: tool, arguments: args }, undefined, { timeout: 2500 });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        return result.structuredContent;
      }
      const response = await fetch(base + '/api/research/' + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args), signal: AbortSignal.timeout(2500),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const health = async () => (await fetch(base + '/health')).json();
    const initial = await request('start', 'start_legal_research', { plan: coveragePlan() });
    const lookup = await request('retrieve', 'research_legal_sources', {
      research_id: initial.research_id, expected_revision: initial.revision,
      tool: 'search_law', arguments: { query: 'fixture query' }, issue_ids: ['case'], purpose: 'timing',
    });
    assert.equal(lookup.pending, true);
    assert.equal(providerActive, true);
    const during = await health();
    assert.equal(during.active_dispatches, 0);
    assert.equal(during.active_requests, 1, 'the installed deployment worker uses this counter');
    assert.equal((await request('status', 'get_legal_research', { research_id: initial.research_id })).pending, true);
    const blocked = await fetch(base + '/api/tools');
    assert.equal(blocked.status, 429, 'the pending provider still holds the only work slot');
    assert.equal((await blocked.json()).code, 'AT_CAPACITY');

    await assert.rejects(runtime.drain(30), { code: 'DRAIN_TIMEOUT' });
    assert.equal((await fetch(base + '/api/tools')).status, 503);
    assert.equal(providerClosed, false);
    release.resolve();
    assert.equal((await runtime.drain(2500)).active_requests, 0);
    assert.equal(providerActive, false);
    await runtime.close();
    assert.equal(providerClosed, true);
  });
}
