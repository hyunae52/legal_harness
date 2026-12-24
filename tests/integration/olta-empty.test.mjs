import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { KoreanLawClient } from '../../dist/koreanLawClient.js';
import { LegalRetrievalClient, TaxLawClient, taxLawOptionsFromEnv } from '../../dist/taxLawClient.js';
import { createApp } from '../../dist/app.js';
import { ResearchService } from '../../dist/research.js';
import { OUTCOME_META } from '../../dist/retrievalOutcome.js';
import { coverageActor, coveragePlan } from '../fixtures/authority-provider.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../.runtime/taxlaw/active.json', import.meta.url), 'utf8'));
function makeClient(enabled = true) {
  const options = taxLawOptionsFromEnv({ TAXLAB_SEARCH_OUTCOME_V1: String(enabled) });
  options.server.args = ['-I', '-X', 'utf8', fileURLToPath(new URL('../fixtures/olta-empty-server.py', import.meta.url)), manifest.cwd];
  // Only the offline HTTP fixture runs at this rate; production limits are unchanged.
  Object.assign(options.server.env, { OLTA_RATE_BURST: '100', OLTA_RATE_PER_MIN: '1000', OLTA_RETRIES: '0' });
  const managed = new KoreanLawClient(options);
  const law = { releaseVersion: '4.15.58', listTools: async () => ({ tools: [] }),
    callTool: async () => { throw Error('Unexpected law call'); }, close: async () => {} };
  return new LegalRetrievalClient(law, new TaxLawClient(managed, enabled), undefined, { enabled });
}

test('Official OLTA parser and harness verification reach stdio, MCP, REST and research', async t => {
  const retrieval = makeClient();
  const runtime = createApp({ law: retrieval, env: { TAXLAB_API_KEY: 'offline-local-key' } });
  const server = runtime.app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer offline-local-key', 'Content-Type': 'application/json' };
  const mcp = new Client({ name: 'olta-outcome-test', version: '1' });
  t.after(async () => { await mcp.close(); await runtime.close(); await new Promise(resolve => server.close(resolve)); });
  await mcp.connect(new SSEClientTransport(new URL(origin + '/sse'), { requestInit: { headers } }));
  for (const name of ['search_local_tax_interpretations', 'search_local_tax_decisions']) {
    const input = { query: '__zero__' };
    const direct = await mcp.callTool({ name, arguments: input });
    assert.equal(direct.isError, false); assert.equal(direct._meta[OUTCOME_META].status, 'empty_confirmed');
    assert.equal(direct.structuredContent.limit, 10); assert.equal(direct.structuredContent.total, 0);
    const rest = await fetch(origin + '/api/analyze', { method: 'POST', headers,
      body: JSON.stringify({ tool: name, query: input.query, arguments: input }) });
    assert.equal(rest.status, 200); assert.deepEqual((await rest.json()).data.result.structuredContent, direct.structuredContent);
    for (const args of [{ ...input, page: 2 }, { ...input, tax_type: '존재하지않는세목' },
      { query: '__ignored_filter__', tax_type: '취득세' }, ...['__missing__', '__contradiction__', '__partial__', '__timeout__',
        '__wrong_collection__', '__attribute_count__'].map(query => ({ query }))]) {
      const failure = await mcp.callTool({ name, arguments: args });
      assert.equal(failure.isError, true, JSON.stringify(args));
      assert.notEqual(failure._meta?.[OUTCOME_META]?.status, 'empty_confirmed');
    }
    const filtered = await mcp.callTool({ name, arguments: { ...input, tax_type: '취득세', sort: 'latest', date_from: '2025-01-01' } });
    assert.equal(filtered._meta[OUTCOME_META].status, 'empty_confirmed');
    const contradiction = await fetch(origin + '/api/analyze', { method: 'POST', headers,
      body: JSON.stringify({ tool: name, query: '__contradiction__', arguments: { query: '__contradiction__' } }) });
    assert.equal(contradiction.status, 502);
    const positive = await mcp.callTool({ name, arguments: { query: '__positive__' } });
    assert.equal(positive.isError, false); assert.ok(positive.structuredContent.items.length > 0);
    const withoutTelemetry = makeClient(false);
    try {
      const reply = await withoutTelemetry.callTool(name, input);
      assert.equal(reply.result._meta[OUTCOME_META].status, 'empty_confirmed');
    } finally { await withoutTelemetry.close(); }
  }
  const research = new ResearchService(retrieval);
  try {
    const initial = await research.run('start_legal_research', coverageActor, { plan: coveragePlan() });
    const state = await research.run('research_legal_sources', coverageActor, { research_id: initial.research_id,
      expected_revision: initial.revision, request_id: randomUUID(), issue_ids: ['case'], purpose: 'support',
      tool: 'search_local_tax_interpretations', arguments: { query: '__zero__' } });
    assert.equal(state.attempts.at(-1).status, 'empty'); assert.equal(state.attempts.at(-1).search.page_size, 10);
    assert.equal(state.legal_verification, 'unverified'); assert.notEqual(state.retrieval_progress.state, 'ready_for_analysis');

    const positive = await research.run('research_legal_sources', coverageActor, { research_id: initial.research_id,
      expected_revision: initial.revision, request_id: randomUUID(), issue_ids: ['case'], purpose: 'support',
      tool: 'search_local_tax_interpretations', arguments: { query: '__positive__' } });
    const observed = positive.attempts.at(-1).search;
    assert.equal(observed.page_size, 10);
    assert.ok(observed.hits.length > 0);
    assert.ok(positive.coverage.candidates.some(candidate => candidate.identity.namespace === 'olta'));

    const court = await research.run('research_legal_sources', coverageActor, { research_id: initial.research_id,
      expected_revision: initial.revision, request_id: randomUUID(), issue_ids: ['case'], purpose: 'context',
      tool: 'search_local_tax_decisions', arguments: { query: '__positive__', type: 'court' } });
    const candidate = court.coverage.candidates.find(c => c.identity.document_id === '20002922');
    assert.equal(candidate?.identity.olta.relationship_num, '60099210');
    const read = await research.run('research_legal_sources', coverageActor, { research_id: initial.research_id,
      expected_revision: initial.revision, request_id: randomUUID(), issue_ids: ['case'], purpose: 'support',
      candidate_id: candidate.candidate_id, tool: 'lookup_local_tax_document',
      arguments: { document_id: '20002922', kind: 'court', relationship_num: '60099210' } });
    const e = read.evidence.find(e => e.document_id === candidate.identity.document_id);
    assert.equal(e?.identity.document_number, candidate.identity.document_number);
    assert.equal(e?.identity.kind, 'unknown');
    assert.equal(e.identity.date, null);
    assert.equal(e.document_version, 'olta:snapshot:' + e.response_hash);
    const assess = (current, evidence, field, version = evidence.document_version) => {
      const passage = evidence.passages.find(p => p.field === field);
      assert.ok(passage);
      return research.run('update_legal_research', coverageActor, { research_id: current.research_id,
        expected_revision: current.revision, expected_state_version: current.state_version,
        requirement_assessments: [{ requirement_id: current.requirements[0].requirement_id, status: 'required',
          reason: '합성 요건의 근거 확인', basis: { kind: 'source', version,
            citation: { evidence_id: evidence.evidence_id, passage_id: passage.passage_id, quote: passage.text.slice(0, 50),
              relation: 'direct', reason: '원문 인용' } } }] });
    };
    // A captured snapshot does not establish the court's authority.
    assert.equal(e.body_scope, 'body_returned');
    assert.equal(e.identity.status, 'unknown');
    await assert.rejects(assess(read, e, 'document.preamble'), { status: 409, code: 'REQUIREMENT_SOURCE_INCOMPLETE' });

    const ruling = positive.coverage.candidates.find(c => c.identity.document_id === '60098758');
    assert.equal(ruling?.identity.olta.kind, 'interpretation');
    const detail = await research.run('research_legal_sources', coverageActor, { research_id: initial.research_id,
      expected_revision: initial.revision, request_id: randomUUID(), issue_ids: ['case'], purpose: 'support',
      candidate_id: ruling.candidate_id, tool: 'lookup_local_tax_document',
      arguments: { document_id: ruling.identity.document_id, kind: 'interpretation' } });
    const source = detail.evidence.find(item => item.document_id === ruling.identity.document_id);
    assert.equal(source?.body_scope, 'body_returned');
    assert.equal(source.identity.olta.registration_date, '2026-04-06');
    assert.equal(source.identity.date, null);
    assert.equal(source.document_version, 'olta:snapshot:' + source.response_hash);
    assert.equal(source.units[0].document_version, source.document_version);
    await assert.rejects(assess(detail, source, 'document.answer', e.document_version),
      { status: 400, code: 'REQUIREMENT_VERSION_MISMATCH' });
    const assessed = await assess(detail, source, 'document.answer');
    assert.equal(assessed.requirements[0].status, 'required');
    assert.equal(assessed.requirements[0].basis.version, source.document_version);
    assert.equal(assessed.requirements[0].basis.evidence_id, source.evidence_id);
  } finally { research.close(); }
});
