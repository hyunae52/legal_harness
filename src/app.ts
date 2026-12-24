import express, { type Request, type Response, type NextFunction } from 'express';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type ListToolsResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { LawMcpError, type KoreanLawClient } from './koreanLawClient.js';
import { retrievalOutcomeMetadata, preserveOutcomeMetadata } from './retrievalOutcome.js';
import { type Actor, AnalyzeSchema, DraftSchema, type FailureService, ServiceError } from './contracts.js';
import { ResearchCapacityError } from './researchRecovery.js';
import { presentResearch } from './researchPresentation.js';
import { GateEngine } from './gates.js';
import { createAuthenticator } from './auth.js';
import { retrievalEnvelope, rawStatuteNavigation, sourceReadingGuide } from './evidence.js';
import { type SourceVerifier } from './sourceVerifier.js';
import { safeToolDiagnostic } from './errorDiagnostics.js';
import { usageFailureCode, withUsageFailureCode } from './usageFailures.js';
import { landingHeaders, landingHtml } from './landing.js';
import { actionsSchema, antigravityConfig, desktopConfig, geminiConfig, gptInstructions, setupMarkdown } from './setup.js';
import { ResearchService, researchPolicyVersion, type ResearchOptions } from './research.js';
import { publishedResearchTools, researchRoutes, researchSchemas, type ResearchTool } from './researchContracts.js';
import { computeCapacityProfile, MemoryPressureGuard, positiveLimit, ResourceBudgets,
  type CapacityProfileOptions, type ResourceOptions } from './resourceBudgets.js';
import { serveStateless, type ObserveDelivery, type RequestGuard } from './statelessHttp.js';
import { PublicAccess, actorBudgetKey, assertNoPublicSession } from './publicAccess.js';
import { inputDiagnostics, ToolInputError } from './inputDiagnostics.js';
import { reasoningPolicy } from './reasoningContracts.js';
import { globalInstructions } from './stageGuides.js';
import { FOLDED_LAW_TOOLS, FOLDED_TAXLAW_TOOLS } from './taxLawClient.js';
import { meterSourceClient, type UsageRecorder } from './usage.js';
import { WorkAdmission, type WorkMode, type WorkOperation, type WorkQueueOptions, type WorkRetention } from './workAdmission.js';

interface Options {
  law: Pick<KoreanLawClient, 'callTool' | 'close' | 'releaseVersion'> & {
    listTools(): Promise<Pick<ListToolsResult, 'tools' | '_meta'>>;
    taxlawRelease?: { version?: string; commit: string } | null;
    documentParserRelease?: { name: string; version: string; commit: string } | null;
    retrievalOutcomeMode?: { enabled: boolean; nts_supported: boolean; contract: string };
  };
  env?: NodeJS.ProcessEnv;
  authenticate?: (request: Request) => Promise<Actor>;
  gates?: GateEngine;
  failures?: FailureService;
  sources?: SourceVerifier;
  maxActive?: number;
  workQueue?: WorkQueueOptions;
  maxSessions?: number;
  maxSseSessions?: number;
  sessionIdleMs?: number;
  researchOptions?: ResearchOptions;
  resourceOptions?: ResourceOptions;
  capacityOptions?: CapacityProfileOptions;
  memoryGuard?: MemoryPressureGuard;
  usage?: UsageRecorder;
  outcomes?: { status(): Record<string, unknown> };
}
export function createApp(options: Options) {
  const env = options.env ?? process.env;
  const law = meterSourceClient(options.law, options.usage);
  const publicAccess = new PublicAccess(env);
  const profile = computeCapacityProfile(env, options.capacityOptions);
  const memoryGuard = options.memoryGuard ?? new MemoryPressureGuard({ env, limitBytes: options.capacityOptions?.memoryLimitBytes });
  const budgets = new ResourceBudgets(env, options.resourceOptions);
  const maxActive = positiveLimit(options.maxActive ?? env.TAXLAB_MAX_ACTIVE, profile.maxActive);
  const admission = new WorkAdmission(maxActive, options.workQueue);
  const maxTransports = positiveLimit(options.maxSessions ?? env.TAXLAB_MAX_TRANSPORTS, profile.maxTransports);
  // Keep legacy shared pool when a caller explicitly passes options.maxSessions without maxSseSessions.
  const maxSseSessions = options.maxSseSessions !== undefined || env.TAXLAB_MAX_SSE_SESSIONS !== undefined
    ? positiveLimit(options.maxSseSessions ?? env.TAXLAB_MAX_SSE_SESSIONS, profile.maxSseSessions)
    : options.maxSessions !== undefined ? undefined : profile.maxSseSessions;
  const maxTransportsPerActor = positiveLimit(env.TAXLAB_MAX_TRANSPORTS_PER_ACTOR, profile.maxTransportsPerActor);
  const auth = options.authenticate ?? createAuthenticator(env, fetch, publicAccess);
  const gates = options.gates ?? new GateEngine();
  const reasoningV2Enabled = options.researchOptions?.reasoningV2Enabled ?? env.REASONING_REVIEW_V2_ENABLED === 'true';
  const publicResearchTools = publishedResearchTools(reasoningV2Enabled, true);
  const authResearchTools = publishedResearchTools(reasoningV2Enabled, false);
  const researchToolsFor = (actor: Actor) => (publicAccess.enabled && actor.kind === 'anonymous' ? publicResearchTools : authResearchTools);
  const research = new ResearchService(law, options.sources ? input => options.sources!.check(input) : undefined, {
    ...options.researchOptions, reasoningV2Enabled,
    limits: {
      maxSessions: profile.researchMaxSessions,
      maxRetainedBytes: profile.researchMaxRetainedBytes,
      maxTotalBytes: profile.researchMaxTotalBytes,
      ...options.researchOptions?.limits,
      yieldMs: Math.max(1, Math.min(options.researchOptions?.limits?.yieldMs ?? 40_000, budgets.limits.responseMs - 1000)),
    },
    beforeSourceCall: actor => {
      memoryGuard.assertHealthy();
      budgets.consume(actor, 'lookup');
      options.researchOptions?.beforeSourceCall?.(actor);
    },
  });
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  const sessions = new Map<string, { actor: Actor; server: Server; transport: SSEServerTransport; touched: number; release: () => void }>();
  let authActive = 0, dispatchActive = 0, stopping = false;
  let mcpActive = 0, sseActive = 0;
  const transportActors = new Map<string, number>();
  const admitTransport = (actor: Actor, kind: 'mcp' | 'sse') => {
    const key = actorBudgetKey(actor), current = transportActors.get(key) ?? 0;
    const poolFull = maxSseSessions === undefined
      ? (mcpActive + sseActive) >= maxTransports
      : kind === 'sse' ? sseActive >= maxSseSessions : mcpActive >= maxTransports;
    if (poolFull || current >= maxTransportsPerActor) throw new ServiceError(429, 'SESSION_CAPACITY');
    if (kind === 'sse') sseActive++; else mcpActive++;
    transportActors.set(key, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (kind === 'sse') sseActive--; else mcpActive--;
      const remaining = (transportActors.get(key) ?? 1) - 1;
      if (remaining) transportActors.set(key, remaining); else transportActors.delete(key);
    };
  };
  const version = law.releaseVersion ?? 'unidentified';
  const work = <T>(operation: WorkOperation<T>, mode: WorkMode = false, signal?: AbortSignal) => admission.run(operation, mode, signal);
  const errorBody = (error: unknown) => {
    if (error instanceof ServiceError && (error.code === 'AT_CAPACITY' || error.code === 'MEMORY_PRESSURE')) return { status: 429,
      body: { code: error.code, retryable: true, retry_after_ms: 5000 } };
    if (error instanceof ResearchCapacityError) return { status: error.status, body: error.publicBody() };
    if (error instanceof ServiceError && error.code === 'PUBLIC_SESSION_REQUIRED') return { status: error.status, body: {
      code: error.code, recovery: { available_actions: ['reuse_original_client_session', 'report_unrecoverable_session'], create_new_research: false,
        note: '같은 대화의 최초 연구 응답에 있는 client_session을 후속 도구 인수에 그대로 넣으세요. 빠진 인수만 수정해 기존 작업을 이어가세요. 핸들을 복구할 수 없으면 결과 불명을 알리고 작업을 자동 재생성하지 마세요. 사용자에게 키를 발급받으라고 하지 마세요.' } } };
    if (error instanceof ToolInputError) return { status: 400, body: error.body };
    if (error instanceof z.ZodError) return { status: 400, body: inputDiagnostics(error) };
    if (error instanceof LawMcpError && error.code==='MCP_TOOL_ERROR' && error.result) return {status:error.status,body:{code:error.code,result:preserveOutcomeMetadata(safeToolDiagnostic(error.result,env),error.result)}};
    if (error instanceof ServiceError || error instanceof LawMcpError) return { status: error.status, body: { code: error.code } };
    return { status: 500, body: { code: 'INTERNAL_ERROR' } };
  };
  const fail = (res: Response, error: unknown) => {
    if (res.headersSent) { res.end(); return; }
    const r = errorBody(error);
    if (r.status === 429 && (!(error instanceof ResearchCapacityError) || error.recovery.retryable)) res.set('Retry-After', '5');
    res.status(r.status).json(r.body);
  };
  const protectedRoute = (handler: (req: Request, res: Response, actor: Actor) => Promise<unknown>) => (req: Request, res: Response) => {
    // The Express route template is server-owned; never use user paths or identifiers as metric labels.
    const route = String(req.route?.path ?? '');
    let restFinish: ((success: boolean, code?: string) => void) | undefined;
    if (options.usage && route.startsWith('/api/')) {
      const name = route.slice(5).replace(/[^a-z0-9]+/g, '_');
      options.usage.registerTools([name]);
      restFinish = options.usage.start('rest', name);
      res.once('finish', () => restFinish?.(res.statusCode < 400, res.locals.usageErrorCode));
      res.once('close', () => restFinish?.(false));
    }
    void (async () => {
      if (stopping) throw new ServiceError(503, 'SHUTTING_DOWN');
      const hasCredentials = req.get('authorization') !== undefined || req.get('x-api-key') !== undefined;
      let actor: Actor;
      if (!hasCredentials && !options.authenticate && req.query.apiKey === undefined) {
        actor = publicAccess.anonymous(req);
      } else {
        // Screen credentialed requests by peer IP before occupying authActive or calling external auth; refund on success.
        const refundPreAuth = hasCredentials ? budgets.admitPreAuth(actorBudgetKey(publicAccess.peerActor(req))) : undefined;
        if (authActive >= 20) throw new ServiceError(429, 'AT_CAPACITY');
        authActive++;
        try { actor = await auth(req); } finally { authActive--; }
        refundPreAuth?.();
      }
      // Authentication can settle after drain begins. Never dispatch that request.
      if (stopping) throw new ServiceError(503, 'SHUTTING_DOWN');
      const origin = req.get('origin');
      if (origin && origin !== (env.PUBLIC_ORIGIN || 'https://law.taxlab.kr')) throw new ServiceError(403, 'ORIGIN_REJECTED');
      budgets.consume(actor, 'request');
      dispatchActive++;
      try { await handler(req, res, actor); } finally { dispatchActive--; }
    })().catch(error => {
      restFinish?.(false, usageFailureCode(error, true));
      fail(res, error);
    });
  };
  const validate = (input: unknown) => gates.validate(DraftSchema.parse(input), version);
  const retrieve = async (actor: Actor, name: string, args: Record<string, unknown>, dates: Record<string, string> = {}, responseDeadline?: number) => {
    assertNoPublicSession(args);
    memoryGuard.assertHealthy();
    budgets.consume(actor, 'lookup');
    // Pass durations to both the retrieval adapter and standalone source clients.
    const timeoutMs = name === 'discover_tools' && responseDeadline !== undefined
      ? Math.floor(responseDeadline - performance.now()) : undefined;
    const result = await law.callTool(name, args, timeoutMs);
    const evidence = { ...retrievalEnvelope(name, args, result.result, result.server?.version ?? version, dates),
      upstream_name: result.server?.name ?? 'unidentified' };
    const reference = rawStatuteNavigation(name, args, result.result);
    const readingGuide = sourceReadingGuide(name, result.result, '/data/result', 0, args);
    return { ...result, evidence, ...(reference ? { retrieval_reference: reference } : {}),
      ...(readingGuide ? { source_reading_guide: readingGuide } : {}) };
  };
  const submit = (actor: Actor, input: unknown) => {
    if (actor.kind === 'anonymous') throw new ServiceError(403, 'AUTH_REQUIRED');
    if (!options.failures) throw new ServiceError(503, 'MAINTENANCE_UNAVAILABLE');
    return options.failures.submit(actor, input);
  };
  const heavyResearchTools = new Set<ResearchTool>(['start_legal_research', 'research_legal_sources', 'run_required_legal_research']);
  const runResearch = async (name: ResearchTool, actor: Actor, input: unknown, retain: WorkRetention,
    checkMaterial?: (data: Record<string, unknown>) => void) => {
    if (heavyResearchTools.has(name)) memoryGuard.assertHealthy();
    const scoped = publicAccess.scope(actor, input, name === 'start_legal_research');
    assertNoPublicSession(scoped.input);
    // Bind request errors to this tool's public contract, before any provider or service execution.
    const toolSchema = researchToolsFor(actor).find(t => t.name === name)?.inputSchema;
    if (toolSchema) {
      const parsed = researchSchemas[name].safeParse(scoped.input);
      if (!parsed.success) throw new ToolInputError(inputDiagnostics(parsed.error, toolSchema, name === 'review_legal_reasoning'));
    }
    const presentOpts = { firstSession: name === 'start_legal_research' && Boolean(scoped.token), reasoningV2Enabled };
    const present = (state: Record<string, unknown>) => publicAccess.result(presentResearch(name, scoped.input, state, presentOpts), scoped.token);
    return present(await research.run(name, scoped.actor, scoped.input, state => {
      const data = present(state); JSON.stringify(data); checkMaterial?.(data);
    }, retain));
  };
  const checkSources = (actor: Actor, input: unknown) => {
    assertNoPublicSession(input);
    if (!options.sources) throw new ServiceError(503, 'SOURCE_VERIFIER_UNAVAILABLE');
    memoryGuard.assertHealthy();
    budgets.consume(actor, 'lookup');
    return options.sources.check(input);
  };
  app.get('/', (_req, res) => res.set(landingHeaders).type('html').send(landingHtml));
  for (const [name, route] of Object.entries(researchRoutes)) {
    app.post('/api/research/' + route, protectedRoute(async (req, res, actor) =>
      res.json(await work(retain => runResearch(name as ResearchTool, actor, req.body, retain), name === 'get_legal_research' ? 'status' : false))));
  }
  const publicHeaders = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' };
  app.get('/setup.md', (_req, res) => res.set(publicHeaders).type('text/plain').send(setupMarkdown));
  app.get('/openapi.json', (_req, res) => res.set(publicHeaders).json(actionsSchema));
  for (const [name, type, body] of [
    ['gemini-settings.json', 'application/json', geminiConfig],
    ['antigravity-mcp.json', 'application/json', antigravityConfig],
    ['chatgpt-desktop.toml', 'text/plain', desktopConfig],
    ['chatgpt-actions.json', 'application/json', JSON.stringify(actionsSchema, null, 2)],
    ['chatgpt-instructions.txt', 'text/plain', gptInstructions],
  ]) app.get('/downloads/' + name, (_req, res) => res.set(publicHeaders).attachment(name).type(type).send(body));
  for (const name of ['taxlab-law.mcpb', 'taxlab-bridge.zip']) app.get('/downloads/' + name, (_req, res) => {
    res.set(publicHeaders).attachment(name).type(name.endsWith('.zip') ? 'application/zip' : 'application/octet-stream');
    res.sendFile(fileURLToPath(new URL('./downloads/taxlab-law.mcpb', import.meta.url)), error => {
      if (error && !res.headersSent) {
        res.removeHeader('Content-Disposition');
        res.status(503).json({ code: 'INSTALLER_UNAVAILABLE' });
      } else if (error) res.destroy();
    });
  });
  app.get('/health', (_req, res) => {
    const mem = memoryGuard.snapshot();
    res.json({ status: stopping ? 'stopping' : 'ok', version: '2.5.0', active_requests: admission.activeWork,
      queued_requests: admission.queued,
      usage_accounting: options.usage?.status() ?? { enabled: false, healthy: false, failed_writes: 0 },
      retrieval_outcomes: { ...(law.retrievalOutcomeMode ?? { enabled: false }),
        ...(options.outcomes ? { recorder: options.outcomes.status() } : {}) },
      access_mode: publicAccess.enabled ? 'public' : 'authenticated',
      active_authentications: authActive, active_dispatches: dispatchActive, release_commit: env.TAXLAB_RELEASE_COMMIT ?? null,
      capacity: { tier: profile.tier, memory_limit_bytes: mem.limit_bytes, memory_usage_bytes: mem.usage_bytes,
        memory_ratio: mem.ratio, memory_pressure: mem.pressured, memory_pressure_threshold: mem.threshold },
      research_harness: { policy: researchPolicyVersion, tools: authResearchTools.length, storage: 'ephemeral',
        limits: research.limitsSummary,
        reasoning_review: { enabled: reasoningV2Enabled, contract: 2, policy: reasoningPolicy } },
      mcp_transport: { endpoint: '/mcp', mode: 'stateless', protocol: '2025-11-25', legacy_endpoint: '/sse',
        active: mcpActive + sseActive, active_mcp: mcpActive, active_sse: sseActive,
        max_transports: maxTransports, max_sse_sessions: maxSseSessions ?? maxTransports,
        max_per_actor: maxTransportsPerActor, max_work: maxActive,
        max_queued_reads: admission.maxQueued, read_queue_wait_ms: admission.waitMs, budgets: budgets.limits },
      mcp_release: law.releaseVersion ?? null, taxlaw_release: law.taxlawRelease ?? null, document_parser: law.documentParserRelease ?? null, rules_version: gates.version, maintenance: options.failures ? 'intake_only' : 'unavailable' });
  });
  app.get('/api/tools', protectedRoute(async (_req, res) => res.json({ status: 'success', data: await work(() => law.listTools()) })));
  app.post('/api/validate', protectedRoute(async (req, res) => res.json(await work(async () => validate(req.body), 'status'))));
  app.post('/api/sources/check', protectedRoute(async (req,res,actor) => {
    res.json(await work(()=>checkSources(actor, req.body)));
  }));
  app.post('/api/analyze', protectedRoute(async (req, res, actor) => {
    const data = AnalyzeSchema.parse(req.body);
    return work(async () => {
      const quality = data.draft_answer ? validate({ draft_answer: data.draft_answer, query: data.query, facts: data.facts,
        skip_gates: data.skip_gates, mode: data.mode, force: data.force, bypass_reason: data.bypass_reason }) : null;
      if (quality?.blocked) { res.locals.usageErrorCode = 'DRAFT_CHECK_FAILED'; return res.status(422).json({ code: 'DRAFT_CHECK_FAILED', quality_gate: quality }); }
      const args = { ...data.arguments };
      if (['legal_research', 'search_law', 'search_decisions', 'search_tax_interpretations', 'search_tax_decisions',
        'search_taxlaw', 'tax_research', 'search_local_tax_interpretations', 'search_local_tax_decisions'].includes(data.tool)) args.query = data.query;
      return res.json({ status: 'success', data: await retrieve(actor, data.tool, args, data.event_dates), quality_gate: quality });
    });
  }));
  app.post('/api/failures', protectedRoute(async (req, res, actor) => res.status(202).json(await work(() => submit(actor, req.body)))));
  app.get('/api/failures/:id', protectedRoute(async (req, res, actor) => {
    if (actor.kind === 'anonymous') throw new ServiceError(403, 'AUTH_REQUIRED');
    const id = z.guid().parse(req.params.id);
    if (!options.failures) throw new ServiceError(503, 'MAINTENANCE_UNAVAILABLE');
    res.json(await work(() => options.failures!.status(actor, id)));
  }));
  app.post('/api/evolve', protectedRoute(async () => { throw new ServiceError(410, 'USE_SUBMIT_FAILURE'); }));

  const checkLegalSourcesTool: Tool = { name:'check_legal_sources',description:'새 upstream 프로세스로 공식 법령 원문과 역할별 사건일 연혁을 다시 조회합니다. 부칙 해석과 예규 유효성은 별도 미검수입니다.',inputSchema:{type:'object',properties:{law_name:{type:'string'},law_id:{type:'string'},article:{type:'string'},event_dates:{type:'object'}},required:['law_name','law_id'],additionalProperties:false}};
  const submitFailureTool: Tool = { name: 'submit_failure', description: '실패를 영속 접수합니다. 접수는 AI 승인이나 PR 생성을 뜻하지 않습니다. 공유 key로는 사전 정의된 합성 사례만 접수할 수 있습니다.', inputSchema: { type: 'object', properties: {
    request_id: { type: 'string', format: 'uuid' }, case_id: { type: 'string' }, category: { type: 'string', enum: ['retrieval', 'validation', 'transport'] }, expected: { type: 'string', enum: ['needs_info', 'retrieval', 'reject_invalid_input'] }, actual: { type: 'string', enum: ['passed', 'empty', 'error', 'accepted_invalid_input'] }
  }, required: ['request_id', 'case_id', 'category', 'expected', 'actual'], additionalProperties: false } };
  const customNames = new Set([...authResearchTools.map(tool => tool.name), checkLegalSourcesTool.name, submitFailureTool.name]);
  const removedMcpTools = new Set([
    'validate_tax_draft', 'validate_legal_draft',
    'prepare_correction_pr', 'create_correction_pr', 'get_correction_pr', 'find_legal_corrections',
  ]);
  options.usage?.registerTools([...customNames, ...FOLDED_LAW_TOOLS, ...FOLDED_TAXLAW_TOOLS]);
  function mcpServer(actor: Actor, guard: RequestGuard = operation => operation(), observe?: ObserveDelivery, responseDeadline?: number) {
    const mcpWork = <T>(operation: WorkOperation<T>, mode: WorkMode = false, signal?: AbortSignal) =>
      guard(() => work(retain => guard(() => operation(retain)), mode, signal));
    const server = new Server({ name: 'taxlab-legal-harness', version: '2.5.0' }, { capabilities: { tools: {} },
      instructions: globalInstructions });
    const visible: Tool[] = [...researchToolsFor(actor), checkLegalSourcesTool, ...(actor.kind === 'anonymous' ? [] : [submitFailureTool])];
    server.setRequestHandler(ListToolsRequestSchema, () => mcpWork(async () => {
      const catalog = await law.listTools();
      return { tools: [...catalog.tools.filter(t => !customNames.has(t.name)), ...visible],
        ...(catalog._meta ? { _meta: catalog._meta } : {}) };
    }, 'status'));
    const measured = async <T>(name: string, operation: () => Promise<T>) => {
      if (!options.usage) return operation();
      if (!observe) return options.usage.measure('mcp', name, operation);
      const finish = options.usage.start('mcp', name);
      try {
        const result = await operation();
        const code = (result as { isError?: boolean })?.isError ? usageFailureCode(result) : undefined;
        observe(failure => finish(!failure && !code, failure ?? code));
        return result;
      } catch (error) {
        finish(false, usageFailureCode(error, true));
        throw error;
      }
    };
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => measured(request.params.name, async () => {
      try {
        return await mcpWork(async retain => {
          const { name, arguments: args = {} } = request.params;
          if (removedMcpTools.has(name)) throw new LawMcpError(400, 'MCP_UNKNOWN_TOOL', 'Unknown tool.');
          if (Object.hasOwn(researchSchemas, name)) {
            const data = await runResearch(name as ResearchTool, actor, args, retain, data => {
              const envelope = { jsonrpc: '2.0', id: extra.requestId, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } };
              if (Buffer.byteLength(JSON.stringify(envelope)) > budgets.limits.responseBytes) throw new ServiceError(502, 'RESPONSE_TOO_LARGE');
            });
            return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
          }
          if(name==='check_legal_sources') {
            const data=await checkSources(actor, args);
            return {content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data};
          }
          if (name === 'propose_tax_rule') throw new ServiceError(410, 'USE_SUBMIT_FAILURE');
          if (name === 'submit_failure') {
            const data = await submit(actor, args);
            return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
          }
          const data = await retrieve(actor, name, args, {}, responseDeadline);
          const readingGuide = sourceReadingGuide(name, data.result, '', (data.retrieval_reference ? 1 : 0) + 1, args);
          return { ...data.result, content: [...(data.retrieval_reference ? [{ type: 'text' as const, text: JSON.stringify({ retrieval_reference: data.retrieval_reference }) }] : []),
            ...(readingGuide ? [{ type: 'text' as const, text: JSON.stringify({ source_reading_guide: readingGuide }) }] : []),
            ...data.result.content],
            _meta: { ...data.result._meta, 'legal-harness/evidence': data.evidence } };
        }, request.params.name === 'get_legal_research' ? 'status' : ['get_law_text', 'search_decisions'].includes(request.params.name), extra.signal);
      } catch (error) {
        if(error instanceof LawMcpError && error.code==='MCP_TOOL_ERROR' && error.result)return withUsageFailureCode({...safeToolDiagnostic(error.result,env),_meta:{'legal-harness/error':error.code,...retrievalOutcomeMetadata(error.result)}}, error);
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(errorBody(error).body) }] };
      }
    }));
    return server;
  }
  app.get('/sse', protectedRoute(async (_req, res, actor) => {
    const release = admitTransport(actor, 'sse');
    const transport = new SSEServerTransport('/messages', res);
    const server = mcpServer(actor);
    sessions.set(transport.sessionId, { actor, server, transport, touched: Date.now(), release });
    res.once('close', () => { release(); sessions.delete(transport.sessionId); void server.close(); });
    try { await server.connect(transport); } catch (error) { release(); sessions.delete(transport.sessionId); await server.close(); throw error; }
  }));
  app.post('/mcp', protectedRoute(async (req, res, actor) => {
    if (Array.isArray(req.body)) throw new ServiceError(400, 'BATCH_NOT_SUPPORTED');
    const release = admitTransport(actor, 'mcp');
    const deadline = performance.now() + budgets.limits.responseMs;
    await serveStateless(req, res, (guard, observe) => mcpServer(actor, guard, observe, deadline), { ...budgets.limits, release });
  }));
  app.all('/mcp', protectedRoute(async (_req, res) => res.set('Allow', 'POST').status(405).json({ code: 'METHOD_NOT_ALLOWED' })));
  app.post('/messages', protectedRoute(async (req, res, actor) => {
    const id = z.guid().parse(req.query.sessionId);
    const session = sessions.get(id);
    if (!session || session.actor.id !== actor.id) throw new ServiceError(404, 'SESSION_NOT_FOUND');
    if (Date.now() - session.touched > (options.sessionIdleMs ?? 900_000)) { session.release(); sessions.delete(id); await session.server.close(); throw new ServiceError(404, 'SESSION_EXPIRED'); }
    session.touched = Date.now();
    await session.transport.handlePostMessage(req, res, req.body);
  }));
  const timer = setInterval(() => {
    for (const [id, session] of sessions) if (Date.now() - session.touched > (options.sessionIdleMs ?? 900_000)) { session.release(); sessions.delete(id); void session.server.close(); }
  }, Math.min(options.sessionIdleMs ?? 900_000, 30_000));
  timer.unref();
  app.use((error: {type?: string}, req: Request, res: Response, _next: NextFunction) => {
    const mapped = error.type === 'entity.too.large' ? new ServiceError(413, 'BODY_TOO_LARGE') : error instanceof SyntaxError ? new ServiceError(400, 'INVALID_JSON') : error;
    if (req.path.startsWith('/api/')) {
      try { budgets.consume(publicAccess.peerActor(req), 'request'); }
      catch (limitError) { fail(res, limitError); return; }
      if (options.usage) {
        options.usage.registerTools(['api_request']);
        options.usage.start('rest', 'api_request')(false, usageFailureCode(mapped, true));
      }
    }
    fail(res, mapped);
  });
  const drain = async (timeoutMs = 60_000) => {
    stopping = true;
    admission.stop();
    const until = performance.now() + timeoutMs;
    while (admission.activeWork || authActive || dispatchActive) {
      if (performance.now() >= until) throw new ServiceError(503, 'DRAIN_TIMEOUT');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return { status: 'drained', active_requests: admission.activeWork, active_authentications: authActive, active_dispatches: dispatchActive };
  };
  return { app, drain, close: async () => { await drain(); clearInterval(timer); research.close(); await Promise.allSettled([...sessions.values()].map(s => s.server.close())); sessions.clear(); await Promise.allSettled([law.close(),options.sources?.close()]); } };
}
