import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { classifyRetrieval, OUTCOME_META } from '../dist/retrievalOutcome.js';
import { observeSearch } from '../dist/researchSearch.js';
import { normalizedSearch } from '../dist/researchSearchScope.js';
import { validOutcomeEvent } from '../dist/outcomeStore.js';
import { LawMcpError } from '../dist/koreanLawClient.js';

const pin = JSON.parse(readFileSync(new URL('../upstreams/korean-taxlaw-mcp.json', import.meta.url), 'utf8'));
const contracts = JSON.parse(readFileSync(new URL('../upstreams/search-outcome-contracts.json', import.meta.url), 'utf8'));
const provider = { name: 'nts', version: contracts.olta.version, commit: contracts.olta.commit };
const official = { name: 'nts', version: pin.version, commit: pin.commit };
const input = { query: 'public synthetic local query' };
const empty = (marker = true, code = 'NOT_FOUND') => ({ isError: true, content: [],
  structuredContent: { ok: false, error: { code, message: 'offline fixture', detail: { emptyConfirmed: marker } } } });
const tools = ['search_local_tax_interpretations', 'search_local_tax_decisions'];

test('Official OLTA zero requires a separate checked first page from every requested source', () => {
  const kinds = [['interpretation', 'moleg'], ['tribunal', 'audit', 'court', 'constitutional']];
  for (const [i, name] of tools.entries()) {
    const counts = kinds[i].map(kind => ({ kind, count: 0 }));
    const evidence = { status: 'checked', page: 1, limit: 10, total: 0, counts, ids: [] };
    const classify = (proof, args = input, result = empty(undefined)) => classifyRetrieval(name, args, official, result, undefined, proof);
    assert.equal(classify(undefined).recovered, false);
    const confirmed = classify(evidence);
    assert.equal(confirmed.event.outcome, 'empty_confirmed');
    assert.equal(validOutcomeEvent(confirmed.event), true);
    assert.equal(observeSearch(name, input, { result: confirmed.result }).status, 'complete');
    for (const proof of [{ status: 'unverified' }, { ...evidence, counts: counts.slice(1) },
      { ...evidence, counts: [{ kind: 'wrong', count: 0 }, ...counts.slice(1)] }]) {
      assert.equal(classify(proof).recovered, false);
    }
    assert.equal(classify(evidence, { ...input, page: 2 }).recovered, false);
    assert.equal(classify(evidence, { ...input, document_number: 'fixture-1' }).recovered, false);
    const conflict = classify({ status: 'mismatch' });
    assert.equal(conflict.result.isError, true); assert.equal(conflict.event.code, 'PARSE_ERROR');
    const falseSuccess = classify(undefined, input, { content: [], structuredContent: {
      total: 0, page: 1, limit: 10, items: [{ kind: kinds[i][0], documentId: '12345' }],
    } });
    assert.equal(falseSuccess.result.isError, true);
    assert.equal(falseSuccess.event.code, 'PARSE_ERROR');
  }
});

test('OLTA: only the reviewed first-page marker normalizes a local list', () => {
  for (const name of tools) {
    const classify = (args = input, result = empty(), identity = provider) => classifyRetrieval(name, args, identity, result);
    const result = classify();
    assert.equal(result.recovered, true); assert.equal(result.event.outcome, 'empty_confirmed');
    assert.equal(result.result.isError, false); assert.equal(validOutcomeEvent(result.event), true);
    assert.equal(result.result.structuredContent.taxLevel, 'local');
    assert.equal(result.result.structuredContent.total, 0); assert.equal(result.result.structuredContent.limit, 10);
    assert.deepEqual(result.result.structuredContent.items, []);
    const obs = observeSearch(name, input, { result: result.result });
    assert.equal(obs.status, 'complete'); assert.equal(obs.total, 0); assert.equal(obs.page_size, 10);
    assert.equal(obs.family, name === tools[0] ? 'administrative' : 'mixed');
    for (const args of [{ ...input, page: 2 }, { ...input, page: '1' }, { ...input, limit: 0 },
      { ...input, limit: 51 }, { ...input, type: 'local_gov' }, { ...input, ignored: true },
      { ...input, document_number: 'fixture-1' }, { ...input, case_number: 'fixture-1' }, { ...input, emptyConfirmed: true }])
      assert.equal(classify(args).recovered, false, JSON.stringify(args));
    for (const identity of [{ ...provider, commit: 'unknown' }, { ...provider, version: '2.1.0.post2' },
      { ...provider, version: 'future' }, { ...provider, name: 'law' }]) assert.equal(classify(input, empty(), identity).recovered, false);
    for (const marker of [false, 'true', 1, null]) assert.equal(classify(input, empty(marker)).recovered, false);
    for (const code of ['TIMEOUT', 'PARSE_ERROR', 'UPSTREAM_ERROR', 'RATE_LIMITED'])
      assert.equal(classify(input, empty(true, code)).event.outcome, 'failed');
    for (const change of [{ total: 1 }, { items: [{}] }, { unresolvedTaxTypes: ['unknown'] },
      { error: { code: 'NOT_FOUND', detail: { emptyConfirmed: true, total: 1 } } },
      { error: { code: 'NOT_FOUND', detail: { emptyConfirmed: true, unresolvedTaxTypes: ['unknown'] } } }]) {
      const bad = empty(); Object.assign(bad.structuredContent, change);
      assert.equal(classify(input, bad).recovered, false);
    }
    const timedOut = empty();
    assert.equal(classifyRetrieval(name, input, provider, timedOut,
      new LawMcpError(504, 'MCP_TIMEOUT', 'Offline timeout', timedOut)).recovered, false);
    const noMarker = empty(); delete noMarker.structuredContent.error.detail.emptyConfirmed;
    const missed = classify(input, noMarker);
    assert.equal(missed.recovered, false);
    assert.equal(observeSearch(name, input, { result: missed.result }).error_code, 'SEARCH_EMPTY_UNPROVED');
    const positive = { isError: false, content: [], structuredContent: { total: 1, page: 1, limit: 10, items: [{ id: 'fixture' }] } };
    assert.strictEqual(classify(input, positive).result.structuredContent, positive.structuredContent);
    assert.equal(classify(input, positive).result._meta[OUTCOME_META].status, 'unclassified');
  }
});

test('OLTA: omitted limit shares the same research scope as explicit limit 10 for all outcomes', () => {
  const name = 'search_local_tax_interpretations', explicit = { ...input, limit: 10 };
  const scope = normalizedSearch(name, input);
  assert.equal(scope.page_size, 10);
  assert.equal(scope.signature, normalizedSearch(name, explicit).signature);
  assert.notEqual(scope.signature, normalizedSearch(name, { ...input, limit: 5 }).signature);

  const positive = { isError: false, content: [], structuredContent: {
    total: 1, page: 1, limit: 10, items: [{ id: 'fixture', title: 'Offline OLTA candidate' }],
  } };
  const marked = classifyRetrieval(name, input, provider, positive).result;
  for (const result of [positive, marked]) {
    const observed = observeSearch(name, input, { result });
    assert.equal(observed.signature, scope.signature);
    assert.equal(observed.status, 'complete');
    assert.equal(observed.hits.length, 1);
    assert.equal(observed.hits[0].identity.document_id, 'fixture');
  }
  const confirmed = classifyRetrieval(name, input, provider, empty()).result;
  const uncertain = classifyRetrieval(name, input, provider, empty(false)).result;
  assert.equal(observeSearch(name, input, { result: confirmed }).signature, scope.signature);
  const failed = observeSearch(name, input, { result: uncertain });
  assert.equal(failed.signature, scope.signature);
  assert.equal(failed.error_code, 'SEARCH_EMPTY_UNPROVED');
});
