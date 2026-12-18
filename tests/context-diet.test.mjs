import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../dist/app.js';
import { publishedResearchTools, researchSchemas, researchTools } from '../dist/researchContracts.js';
import { inputDiagnostics } from '../dist/inputDiagnostics.js';
import { buildStageGuide, globalInstructions } from '../dist/stageGuides.js';
import { presentResearch } from '../dist/researchPresentation.js';
import { LegalRetrievalClient, FOLDED_LAW_TOOLS, FOLDED_TAXLAW_TOOLS, taxLawTools } from '../dist/taxLawClient.js';

test('CD-01: published research tools keep v1 Citation inline without $ref, strip regex noise, and hide v2 fields when OFF', () => {
  const v1Tools = publishedResearchTools(false);
  assert.equal(v1Tools.length, 8);
  assert.equal(v1Tools.some(t => ['prepare_reasoning_review', 'submit_reasoning_review'].includes(t.name)), false);

  for (const tool of v1Tools) {
    assert.ok((tool.description ?? '').length <= 140, `${tool.name} description too long: ${tool.description?.length}`);
  }

  const review = v1Tools.find(t => t.name === 'review_legal_reasoning');
  assert.ok(review);
  const raw = JSON.stringify(review);
  const allV1Raw = JSON.stringify(v1Tools);
  assert.ok(raw.length <= 8_800, `v1 review_legal_reasoning expected <= 8800 chars, got ${raw.length}`);
  assert.equal(allV1Raw.includes('"$ref"'), false, 'v1 published schemas must avoid $ref for cross-client (Codex/OpenAI/Qwen) parser compatibility');
  assert.equal(allV1Raw.includes('"oneOf"'), false, 'v1 published schemas must normalize oneOf to anyOf so OpenAI/Codex does not drop basis/answer');
  assert.equal(raw.includes('bridge_reason'), true, 'Citation properties must be inline and visible');
  assert.equal(allV1Raw.includes('[0-9a-fA-F]{8}'), false, 'published schema must omit verbose UUID regex patterns');
  assert.equal(allV1Raw.includes('^[a-zA-Z]'), true, 'published schema must keep short ASCII ID patterns so models do not send Korean slugs');
  const runReq = v1Tools.find(t => t.name === 'run_required_legal_research');
  assert.equal(runReq.inputSchema.properties.max_steps.maximum, 4, 'published schema must preserve integer bounds like max_steps <= 4');
  assert.equal(raw.includes('"maxLength"'), false, 'published schema must omit maxLength noise');
  assert.equal(raw.includes('answer_blocks'), false, 'v2 fields must be omitted when reasoningV2Enabled=false');
  assert.equal(raw.includes('legal_tests'), false, 'v2 legal_tests must be omitted when reasoningV2Enabled=false');
  assert.equal(raw.includes('correction_needed'), false, 'legacy correction_needed should be omitted from published schema');

  const v2Tools = publishedResearchTools(true);
  assert.equal(v2Tools.length, 10);
  const reviewV2 = v2Tools.find(t => t.name === 'review_legal_reasoning');
  assert.ok(reviewV2.inputSchema.properties.answer_blocks, 'v2 fields must appear when enabled');
  assert.ok(JSON.stringify(reviewV2).length <= 18_000, `v2 review_legal_reasoning expected <= 18000 chars, got ${JSON.stringify(reviewV2).length}`);

  const totalV1 = JSON.stringify(v1Tools).length;
  assert.ok(totalV1 <= 23_000, `8 v1 research tools expected <= 23000 chars, got ${totalV1}`);
});

test('CD-02: server-side Zod stays strict for v2 fields, bad UUIDs, and unknown keys despite compact published schema', () => {
  const canonicalReview = researchTools.find(t => t.name === 'review_legal_reasoning').inputSchema;
  const bad = {
    research_id: 'not-a-uuid',
    expected_revision: 1,
    expected_state_version: 1,
    draft_answer: '답변 초안',
    analysis: [{
      issue_id: 'i1', conclusion_mode: 'conditional', withholding_reason: '근거 확인 필요',
      claims: [], counter_evidence: [], unknowns: [], next_queries: [],
      timing: { status: 'unresolved', reason: '확인', date_roles: [] },
      exceptions: { status: 'unresolved', reason: '확인' },
      legal_tests: [],
    }],
    secret_extra_key: 'do-not-echo-secret',
  };
  const parsed = researchSchemas.review_legal_reasoning.safeParse(bad);
  assert.equal(parsed.success, false);
  const diag = inputDiagnostics(parsed.error, canonicalReview);
  assert.equal(diag.code, 'INVALID_INPUT');
  assert.equal(JSON.stringify(diag).includes('secret_extra_key'), false);
  assert.equal(JSON.stringify(diag).includes('do-not-echo-secret'), false);
  assert.ok(diag.issues.some(i => i.path === 'research_id' && i.format === 'uuid'));
  assert.ok(diag.issues.some(i => i.code === 'unrecognized_keys'));
});

test('CD-03: globalInstructions stays <= 600 chars and contains routing without stage/profile/PR bloat', () => {
  assert.ok(globalInstructions.length <= 600, `globalInstructions too long: ${globalInstructions.length}`);
  assert.equal(globalInstructions.includes('temporary_two_homes'), false);
  assert.equal(globalInstructions.includes('prepare_correction_pr'), false);
  assert.equal(globalInstructions.includes('validate_legal_draft'), false);
  assert.equal(globalInstructions.includes('research-response-v3'), false);
  assert.equal(globalInstructions.includes('next_step_guide'), true);
});

test('CD-04: buildStageGuide injects only current branch guidance and profile rules only when matched', () => {
  const generalAsk = buildStageGuide({
    tool: 'start_legal_research',
    nextAction: 'ask_user',
    profiles: ['general'],
    firstSession: true,
  });
  assert.equal(generalAsk.stage, 'interview');
  assert.equal(generalAsk.profile_note, undefined);
  assert.ok(generalAsk.rules.some(r => r.includes('answer_legal_question')));
  assert.ok(generalAsk.rules.some(r => r.includes('client_session')));

  const twoHomeAsk = buildStageGuide({
    tool: 'start_legal_research',
    nextAction: 'ask_user',
    profiles: ['temporary_two_homes'],
  });
  assert.equal(twoHomeAsk.stage, 'interview');
  assert.ok(twoHomeAsk.profile_note?.includes('housing_timeline'));
  assert.ok(twoHomeAsk.profile_note?.includes('old_home_acquired'));

  const reqAssess = buildStageGuide({ tool: 'start_legal_research', nextAction: 'assess_requirements', evidenceCount: 0 });
  assert.equal(reqAssess.stage, 'requirements');
  assert.ok(reqAssess.rules.some(r => r.includes('requirement_assessments') && r.includes('basis:{kind:"source"')));
  assert.ok(reqAssess.rules.some(r => r.includes('research_legal_sources')), 'must remind to fetch source before source-backed necessity assessment when evidenceCount=0');

  const retrieve = buildStageGuide({ tool: 'start_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: true, evidenceCount: 0 });
  assert.equal(retrieve.stage, 'retrieve');
  assert.ok(retrieve.rules.some(r => r.includes('run_required_legal_research')));

  const reviewReady = buildStageGuide({ tool: 'run_required_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: false, evidenceCount: 2, reasoningV2Enabled: false });
  assert.equal(reviewReady.stage, 'review');
  assert.ok(reviewReady.rules.some(r => r.includes('review_legal_reasoning') && r.includes('draft_answer')));
  assert.ok(reviewReady.rules.some(r => r.includes('relation') && r.includes('passage_id') && r.includes('quote')));
  assert.equal(reviewReady.rules.some(r => r.includes('prepare_reasoning_review')), false);

  const reviewReadyV2 = buildStageGuide({ tool: 'run_required_legal_research', nextAction: 'research_sources_and_review', retrievalAllowed: false, evidenceCount: 2, reasoningV2Enabled: true });
  assert.ok(reviewReadyV2.rules.some(r => r.includes('prepare_reasoning_review')));
});

test('CD-05: presentResearch attaches next_step_guide and stays <= 30,000 bytes even under heavy previews (Review Focus #3)', () => {
  const big = '가'.repeat(3_500);
  const state = {
    status: 'in_progress', research_id: '11111111-1111-4111-8111-111111111111', revision: 1, state_version: 1,
    expires_at: '2099-01-01T00:00:00Z', policy_version: 'test', pending: false, remaining_attempts: 30,
    legal_verification: 'unverified',
    plan: { issues: [{ id: 'i1', profile: 'temporary_two_homes' }] },
    interview: { next_action: 'ask_user', next_question: { question_id: 'q1', question: '취득일?' }, unresolved_count: 1, assessment_pending_count: 0 },
    retrieval_progress: { state: 'ready', pending_search_count: 0, source_gap_count: 0 },
    recovery: { available_actions: ['answer_question'] },
    review_worklist: Array.from({ length: 10 }, (_, i) => ({ candidate_id: 'c' + i, title: big })),
    requirements: Array.from({ length: 10 }, (_, i) => ({ requirement_id: 'r' + i, missing: true, status: 'required', reason: big })),
    evidence_index: Array.from({ length: 10 }, (_, i) => ({ evidence_id: 'e' + i, document_id: big })),
  };
  const out = presentResearch('start_legal_research', {}, state, { firstSession: true });
  assert.equal(out.next_step_guide.stage, 'interview');
  assert.ok(out.next_step_guide.profile_note?.includes('housing_timeline'));
  assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= 30_000);

  const reqPage = presentResearch('get_legal_research', { research_id: state.research_id, view: 'requirements', limit: 10 }, state);
  assert.equal(reqPage.next_step_guide?.stage, 'requirements');
  assert.ok(reqPage.next_step_guide?.rules.some(r => r.includes('basis:{kind:"source"')));
});

function retrievalFixture({ lawFailsDiscover = false } = {}) {
  const lawCalls = [];
  const taxCalls = [];
  const fakeLawTools = [
    { name: 'search_law', description: '법령 검색', inputSchema: { type: 'object' } },
    { name: 'get_law_text', description: '법령 원문', inputSchema: { type: 'object' } },
    { name: 'get_annexes', description: '별표·서식 조회', inputSchema: { type: 'object', properties: { mst: { type: 'string' } } } },
    { name: 'ordinance_radar', description: '자치법규 조례', inputSchema: { type: 'object' } },
    { name: 'legal_research', description: '법령 리서치', inputSchema: { type: 'object' } },
    { name: 'legal_analysis', description: '법령 분석', inputSchema: { type: 'object' } },
    { name: 'discover_tools', description: '전문도구 검색', inputSchema: { type: 'object', properties: { intent: { type: 'string' } }, required: ['intent'] } },
    { name: 'execute_tool', description: '전문도구 실행', inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, params: { type: 'object' } }, required: ['tool_name', 'params'] } },
  ];
  const law = {
    releaseVersion: '4.15.55',
    listTools: async () => ({ server: { name: 'korean-law', version: '4.15.55' }, tools: fakeLawTools }),
    callTool: async (name, args) => {
      lawCalls.push({ name, args });
      if (lawFailsDiscover && name === 'discover_tools') throw new Error('upstream discover offline');
      return { server: { name: 'korean-law', version: '4.15.55' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ upstream: name, args }) }] } };
    },
    close: async () => {},
  };
  const taxlaw = {
    releaseVersion: '2.1.0.post2',
    commit: 'fixture',
    listTools: async () => ({ server: { name: 'korean-taxlaw', version: '2.1.0.post2' }, tools: taxLawTools }),
    callTool: async (name, args) => {
      taxCalls.push({ name, args });
      return { server: { name: 'korean-taxlaw', version: '2.1.0.post2' }, result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, taxTool: name, args }) }], structuredContent: { ok: true, taxTool: name, args } } };
    },
    close: async () => {},
  };
  return { client: new LegalRetrievalClient(law, taxlaw), lawCalls, taxCalls };
}

test('CD-06: LegalRetrievalClient folds 9 tools, keeps local-tax first-class, and routes folded execute_tool cleanly', async () => {
  const { client, lawCalls, taxCalls } = retrievalFixture();
  const listed = (await client.listTools()).tools.map(t => t.name);
  for (const hidden of [...FOLDED_LAW_TOOLS, ...FOLDED_TAXLAW_TOOLS]) {
    assert.equal(listed.includes(hidden), false, `${hidden} must be folded out of listTools`);
  }
  for (const localTax of ['search_local_tax_interpretations', 'search_local_tax_decisions', 'lookup_local_tax_document']) {
    assert.equal(listed.includes(localTax), true, `${localTax} must stay first-class`);
  }

  const foundForms = await client.callTool('discover_tools', { intent: '서식' });
  const textForms = foundForms.result.content.map(c => c.text).join('\n');
  assert.ok(textForms.includes('search_tax_forms'), 'discover_tools must find folded tax form tool');
  assert.ok(textForms.includes('get_annexes'), 'discover_tools must find folded law annex tool');

  const execTax = await client.callTool('execute_tool', { tool_name: 'search_tax_forms', params: { query: '양도소득세' } });
  assert.equal(taxCalls.length, 1);
  assert.equal(taxCalls[0].name, 'search_tax_forms');
  assert.equal(execTax.result.structuredContent.taxTool, 'search_tax_forms');

  await client.callTool('execute_tool', { tool_name: 'get_annexes', params: { mst: '123' } });
  assert.equal(lawCalls.at(-1).name, 'get_annexes');

  // Direct call still works for internal research harness / REST /api/analyze
  await client.callTool('search_tax_guidance', { query: '감가상각' });
  assert.equal(taxCalls.at(-1).name, 'search_tax_guidance');
});

test('CD-07: execute_tool rejects malformed params (Review Focus #1) and discover_tools survives upstream outage when folded tools match (Review Focus #2)', async () => {
  const { client, lawCalls, taxCalls } = retrievalFixture({ lawFailsDiscover: true });

  for (const badParams of [null, 'string', ['array'], 123]) {
    await assert.rejects(
      client.callTool('execute_tool', { tool_name: 'search_tax_forms', params: badParams }),
      e => e.status === 400 && e.code === 'INVALID_INPUT',
    );
  }
  assert.equal(taxCalls.length, 0, 'bad params must not call taxlaw');

  // Unknown tool delegates to korean-law-mcp execute_tool
  await client.callTool('execute_tool', { tool_name: 'ftc_decision_search', params: { query: '공정위' } });
  assert.equal(lawCalls.at(-1).name, 'execute_tool');

  // Upstream discover fails, but local folded tool match still returns cleanly
  const fallback = await client.callTool('discover_tools', { intent: '별표' });
  const joined = fallback.result.content.map(c => c.text).join('\n');
  assert.ok(joined.includes('get_annexes'));

  // Upstream discover fails AND nothing local matches -> surfaces error
  await assert.rejects(client.callTool('discover_tools', { intent: 'zzz-no-local-match-999' }), /upstream discover offline/);
});

test('CD-08: MCP handshake stays <= 40,000 chars, removes correction PR & MCP validate_*, and keeps REST /api/validate working (Review Focus #5)', async t => {
  const { client: retrieval } = retrievalFixture();
  const runtime = createApp({
    law: retrieval,
    env: { TAXLAB_PUBLIC_ACCESS: '1', TAXLAB_PUBLIC_SESSION_SECRET: 'diet-budget-fixture-0123456789abcdef' },
  });
  const server = createServer(runtime.app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const mcp = new Client({ name: 'diet-check', version: '1' });
  t.after(async () => { await mcp.close(); await runtime.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));

  const instructions = mcp.getInstructions() ?? '';
  assert.ok(instructions.length <= 800, `instructions expected <= 800 chars, got ${instructions.length}`);
  const listed = await mcp.listTools();
  const names = listed.tools.map(x => x.name);
  for (const gone of ['prepare_correction_pr', 'create_correction_pr', 'get_correction_pr', 'find_legal_corrections', 'validate_legal_draft', 'validate_tax_draft', 'prepare_reasoning_review', 'submit_reasoning_review']) {
    assert.equal(names.includes(gone), false, `${gone} must not appear in default MCP tools/list`);
  }
  assert.equal(names.includes('check_legal_sources'), true);
  assert.equal(names.includes('search_local_tax_interpretations'), true);

  const surface = instructions + JSON.stringify(listed.tools);
  assert.ok(surface.length <= 40_000, `MCP handshake surface expected <= 40000 chars, got ${surface.length}`);
  assert.equal(surface.includes('prepare_correction_pr'), false, 'zero PR footer strings allowed');

  // Calling removed/unexposed MCP tools returns clean error (never 500)
  for (const gone of ['prepare_correction_pr', 'validate_legal_draft', 'validate_tax_draft']) {
    const res = await mcp.callTool({ name: gone, arguments: {} });
    assert.equal(res.isError, true, `${gone} must fail over MCP`);
    assert.equal(JSON.parse(res.content[0].text).code === 'INTERNAL_ERROR', false);
  }

  // REST /api/corrections/* -> 404, anonymous /api/failures -> 403 AUTH_REQUIRED, /health omits correction_pr
  const corrRes = await fetch(base + '/api/corrections/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(corrRes.status, 404);
  const failRes = await fetch(base + '/api/failures', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(failRes.status, 403);
  assert.equal((await failRes.json()).code, 'AUTH_REQUIRED');
  const health = await (await fetch(base + '/health')).json();
  assert.equal('correction_pr' in health, false);

  // Legacy REST /api/validate & /api/analyze stay 200
  const valRes = await fetch(base + '/api/validate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft_answer: '테스트 초안' }) });
  assert.equal(valRes.status, 200);
  const anRes = await fetch(base + '/api/analyze', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '소득세법', tool: 'search_law' }) });
  assert.equal(anRes.status, 200);
});
