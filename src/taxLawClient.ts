import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { assertNoOutputPath, KoreanLawClient, LawMcpError, type LawMcpOptions } from './koreanLawClient.js';
import { documentParserFromEnv, parserPin } from './documentParser.js';
import { attachmentTool, TaxAttachmentClient } from './taxAttachment.js';
import { taxDocumentBody } from './taxDocumentBody.js';
import { positiveLimit } from './resourceBudgets.js';
import { classifyRetrieval, outcomeEnabled, retrievalOperation, isNtsDocumentRead, supportsNtsProof, supportsOfficialSearchVerification,
  shouldVerifyOfficialSearch, TAXLAW_SEARCH_VERIFIER_TOOL, OLTA_LIST_DEFAULT_LIMIT, OUTCOME_VERSION,
  type OutcomeEvent, type ProviderIdentity } from './retrievalOutcome.js';

const pin = JSON.parse(readFileSync(new URL('../upstreams/korean-taxlaw-mcp.json', import.meta.url), 'utf8')) as {
  repository: string; commit: string; version: string;
};
// Input schemas and descriptions come from the pinned server's real tools/list.
// Omit its {result: string} output schema: normalizeTaxLawResult decodes that wrapper.
// Discovery stays available when an optional provider is temporarily down.
export const taxLawTools: Tool[] = JSON.parse(readFileSync(new URL('../upstreams/korean-taxlaw-mcp.tools.json', import.meta.url), 'utf8'));
export const taxLawToolNames = new Set(taxLawTools.map(t => t.name));
const ReleaseSchema = z.object({
  version: z.literal(pin.version), commit: z.literal(pin.commit),
  python: z.string().refine(isAbsolute), cwd: z.string().refine(isAbsolute),
}).strict();

export function taxLawOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): LawMcpOptions | undefined {
  const manifest = env.TAXLAW_MCP_RELEASE_FILE || fileURLToPath(new URL('../.runtime/taxlaw/active.json', import.meta.url));
  if (!existsSync(manifest)) {
    if (env.TAXLAW_MCP_RELEASE_FILE) throw new Error('Configured TAXLAW_MCP_RELEASE_FILE is missing.');
    return undefined;
  }
  const release = ReleaseSchema.parse(JSON.parse(readFileSync(manifest, 'utf8')));
  if (!existsSync(release.python) || !existsSync(release.cwd)) throw new Error('Tax-law MCP installation is missing.');
  const timeout = z.coerce.number().int().min(100).max(60_000);
  return {
    server: {
      command: release.python, args: ['-I', '-X', 'utf8', fileURLToPath(new URL('../scripts/taxlaw-search-adapter.py', import.meta.url))], cwd: release.cwd,
      // Never forward Express credentials, proxy configuration, or Python path injection.
      env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', FASTMCP_LOG_LEVEL: 'WARNING', DO_NOT_TRACK: '1',
        TAXLAW_TIMEOUT_MS: String(timeout.max(55_000).parse(env.TAXLAW_HTTP_TIMEOUT_MS ?? 12_000)),
        TAXLAW_RETRIES: z.enum(['0', '1']).parse(env.TAXLAW_HTTP_RETRIES ?? '1'),
        TAXLAW_RATE_PER_MIN: String(positiveLimit(env.TAXLAW_RATE_PER_MIN, 60)),
        TAXLAW_RATE_BURST: String(positiveLimit(env.TAXLAW_RATE_BURST, 5)),
        TAXLAW_HTTP_MAX_CONNECTIONS: env.TAXLAW_HTTP_MAX_CONNECTIONS === '0'
          ? '0' : String(positiveLimit(env.TAXLAW_HTTP_MAX_CONNECTIONS, 10)),
        TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS: String(positiveLimit(env.TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS, 5)),
        TAXLAW_BODY_LIMIT: '30000', TAXLAW_CACHE_MAX: '64' },
    },
    connectTimeoutMs: timeout.parse(env.TAXLAW_MCP_CONNECT_TIMEOUT_MS || 60_000),
    requestTimeoutMs: timeout.parse(env.TAXLAW_MCP_TIMEOUT_MS || 60_000),
    maxConcurrentCalls: positiveLimit(env.TAXLAW_MCP_MAX_CONCURRENT_CALLS, 2), releaseVersion: release.version,
    credentialPolicy: 'none', providerName: 'korean-taxlaw-mcp',
  };
}

const errorStatus: Record<string, number> = {
  NOT_FOUND: 404, DETAIL_NOT_AVAILABLE: 502, UPSTREAM_ERROR: 502, PARSE_ERROR: 502,
  RATE_LIMITED: 429, INVALID_INPUT: 400, AMBIGUOUS_DOCUMENT_NUMBER: 409, LOOKUP_INCOMPLETE: 502, TIMEOUT: 504,
};
function malformed(): never {
  throw new LawMcpError(502, 'TAXLAW_INVALID_RESPONSE', 'Tax-law MCP returned an unrecognized response.');
}

function taxLawResponseText(result: CallToolResult) {
  const structured = result.structuredContent;
  return typeof structured?.result === 'string' ? structured.result
    : result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
}

/** Upstream returns [ERROR_CODE] as a successful MCP string: promote it to a real failure. */
export function normalizeTaxLawResult(result: CallToolResult): CallToolResult {
  const raw = taxLawResponseText(result);
  if (raw.length > 2_000_000) return malformed();
  const match = /^\[([A-Z_]+)\]\r?\n([\s\S]+)$/.exec(raw);
  if (!match) return malformed();
  const label = match[1];
  let payload: Record<string, unknown>;
  try { payload = z.record(z.string(), z.unknown()).parse(JSON.parse(match[2])); } catch { return malformed(); }
  if (label !== 'OK') {
    const error = z.object({ code: z.string(), message: z.string() }).passthrough().safeParse(payload.error);
    if (!errorStatus[label] || payload.ok !== false || !error.success || error.data.code !== label) return malformed();
    const normalized = { ...result, isError: true, structuredContent: payload,
      content: [{ type: 'text' as const, text: JSON.stringify(payload) }] };
    throw new LawMcpError(errorStatus[label], 'MCP_TOOL_ERROR', 'Tax-law source retrieval failed.', normalized);
  }
  if (result.isError || payload.ok === false || payload.error) return malformed();
  return { ...result, isError: false, structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

type ManagedClient = Pick<KoreanLawClient, 'listTools' | 'callTool' | 'close' | 'releaseVersion'>
  & Partial<Pick<KoreanLawClient, 'requestTimeoutMs'>>;

function taxLawProviderArgs(name: string, args: Record<string, unknown>) {
  const localList = (name === 'search_local_tax_interpretations' || name === 'search_local_tax_decisions')
    && retrievalOperation(name, args) === 'list_search';
  return localList && args.limit === undefined ? { ...args, limit: OLTA_LIST_DEFAULT_LIMIT } : args;
}

export class TaxLawClient {
  readonly commit = pin.commit;
  constructor(private readonly client: ManagedClient, private readonly normalizeThrown = false) {}
  get releaseVersion() { return this.client.releaseVersion; }
  get requestTimeoutMs() { return this.client.requestTimeoutMs; }
  async listTools() { return { server: { name: 'korean-taxlaw', version: pin.version }, tools: taxLawTools }; }
  async verifySearch(name: string, args: Record<string, unknown>, timeoutMs: number) {
    if (!(timeoutMs > 0)) return undefined;
    try {
      const response = await this.client.callTool(TAXLAW_SEARCH_VERIFIER_TOOL, {
        source_tool: name, arguments: taxLawProviderArgs(name, args),
      }, timeoutMs);
      return response.result.structuredContent;
    } catch { return undefined; }
  }
  async callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<Awaited<ReturnType<ManagedClient['callTool']>>> {
    if (!taxLawToolNames.has(name)) throw new LawMcpError(400, 'MCP_UNKNOWN_TOOL', 'Unknown tax-law tool.');
    let response;
    try { response = await this.client.callTool(name, taxLawProviderArgs(name, args), timeoutMs); }
    catch (error) {
      // Some transports throw isError before the tax string envelope is decoded.
      if (this.normalizeThrown && error instanceof LawMcpError && error.result
        && /^\[[A-Z_]+\]\r?\n/.test(taxLawResponseText(error.result))) normalizeTaxLawResult(error.result);
      throw error;
    }
    const result = normalizeTaxLawResult(response.result);
    const document = z.record(z.string(), z.unknown()).safeParse(result.structuredContent?.document);
    // lookup_tax_document does not promote get_document's bodyUnavailable marker.
    // Do not let a found metadata record masquerade as a successful body read.
    if (document.success && document.data.bodyUnavailable === true && args.include_full_text !== false
      && isNtsDocumentRead(name, args)) {
      const failure = { ok: false, error: { code: 'DETAIL_NOT_AVAILABLE',
        message: '문서는 찾았으나 국세청 본문을 확보하지 못했습니다.', detail: { document: document.data } },
        guardrail: '메타데이터와 원문 링크만 확인된 상태입니다. 본문 내용을 추측하지 마세요.' };
      throw new LawMcpError(502, 'MCP_TOOL_ERROR', 'NTS document body unavailable.', {
        isError: true, content: [{ type: 'text', text: JSON.stringify(failure) }], structuredContent: failure,
      });
    }
    const truncated = document.success ? Object.entries(document.data)
      .filter(([, value]) => typeof value === 'string' && value.includes('나머지는 sourceUrl 원문에서 확인하세요.'))
      .map(([key]) => key) : [];
    return { ...response, result: { ...result, _meta: { ...result._meta, 'legal-harness/taxlaw': {
      commit: this.commit, truncated_fields: truncated,
      ...(this.releaseVersion === pin.version ? { repository: pin.repository } : {}),
      body_scope: document.success
        ? taxDocumentBody(document.data, args, name.includes('local_tax'), truncated.length ? 'partial' : undefined).scope
        : 'not_assessed',
      completeness: 'unverified',
    } } } };
  }
  close() { return this.client.close(); }
}

const ASCII_WORD = /^[a-z0-9_]+$/;
const TAX_GUIDANCE_KEYWORDS = ['집행기준', '기본통칙', '통칙', '세법가이드', '세법고시', '국세고시', '세법훈령', '국세훈령', 'guidance'];
const FOLDED_TOOL_SPECS: Record<string, { provider: 'law' | 'taxlaw'; keywords: string[] }> = {
  get_annexes: { provider: 'law', keywords: ['별표', '서식', '별지', '세액표', '첨부표', '양식', '신고서', 'annex', 'annexes', 'table', 'tables', 'form', 'forms'] },
  ordinance_radar: { provider: 'law', keywords: ['조례', '자치법규', '지방자치', 'ordinance', 'ordinances'] },
  legal_research: { provider: 'law', keywords: ['법령리서치', '종합리서치', '법령종합'] },
  legal_analysis: { provider: 'law', keywords: ['법령분석', '조문분석', '비교분석'] },
  search_tax_guidance: { provider: 'taxlaw', keywords: TAX_GUIDANCE_KEYWORDS },
  get_tax_guidance: { provider: 'taxlaw', keywords: TAX_GUIDANCE_KEYWORDS },
  search_tax_forms: { provider: 'taxlaw', keywords: ['서식', '신고서', '양식', '별지', '세법서식', 'form', 'forms'] },
  search_taxlaw: { provider: 'taxlaw', keywords: ['국세통합', '세법통합', '세법검색', '국세통합검색', '세법통합검색', 'taxlaw'] },
  tax_research: { provider: 'taxlaw', keywords: ['세법리서치', '세법종합', '국세리서치'] },
};

export const FOLDED_LAW_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(FOLDED_TOOL_SPECS).filter(([, s]) => s.provider === 'law').map(([name]) => name),
);
export const FOLDED_TAXLAW_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(FOLDED_TOOL_SPECS).filter(([, s]) => s.provider === 'taxlaw').map(([name]) => name),
);

const FOLDED_EXPOSED_LINE = new RegExp(`^(\\s*-\\s*)(${[...FOLDED_LAW_TOOLS].join('|')})(:\\s*)노출 도구[^\\n]*`, 'gm');
const DIRECT_CALL_FOOTER = /(^|\n)([a-z0-9_, ]+)는 그대로 호출하세요\.(\s*나머지는 execute_tool 경유입니다\.)?/g;

const PUBLISHED_DESCRIPTIONS: Record<string, string> = {
  discover_tools: '접힌 법령·세법 도구(별표 get_annexes, 조례 ordinance_radar, 세법 서식 search_tax_forms, 집행기준, 통합검색)와 법제처 전문도구 80+개를 의도(intent)로 검색합니다.',
  execute_tool: 'discover_tools로 찾은 접힌 법령·세법 도구 또는 법제처 전문도구를 tool_name과 params로 실행합니다.',
  search_law: '법령·조례·행정규칙명 키워드 검색으로 lawId·mst를 찾습니다. 약칭 자동 변환 및 폐지·시행예정 개정 병기.',
  get_law_text: 'mst 또는 lawId로 법령 조문 전문 조회. jo는 "제148조의2"·"부칙" 자연어 표기 지원, 과거 시점은 efYd(YYYYMMDD) 지정.',
  search_decisions: '판례·해석례·헌재·행심·조세심판·부처해석 등 23개 도메인 통합 검색(domain 선택). 판례 법리·사실관계 탐색은 options.search="both", 본문 포함은 options.includeText=true.',
  lookup_tax_document: '국세청 문서번호로 해석례·판례·결정례 원문 정확 일치 조회(표기 편차 자동 정규화). 중복 번호는 context_query로 구분, 문서번호를 알면 검색보다 우선 사용.',
  search_tax_interpretations: '국세청 세법해석례 목록 검색(본문 get_tax_document). 공백=AND, match="any"=OR. 정비 이력은 type="maintenance"와 query=문서번호, 문서 본문 정확 조회는 lookup_tax_document.',
  search_tax_decisions: '국세청·조세심판원·법원·헌재·감사원(audit_appeal)·납보위(taxpayer_protection) 판례·결정례 목록 검색(본문은 get_tax_document). 사건번호는 case_number 정확 조회.',
  get_tax_document: 'ntst_dcm_id(검색 결과 ID) 또는 document_number로 국세청 문서 1건 본문 조회.',
  search_local_tax_interpretations: '지방세(취득세·재산세 등) 행정안전부·법제처 해석례 목록 검색. 지자체는 type="local_gov", 본문은 lookup_local_tax_document.',
  search_local_tax_decisions: '지방세 불복 결정례·판례(조세심판원·감사원·법원·헌재) 목록 검색. 본문은 lookup_local_tax_document.',
  lookup_local_tax_document: '지방세 문서를 document_number 또는 document_id+kind로 정확 일치 본문 조회(표기 편차 자동 정규화).',
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v));

const isNullSchema = (v: unknown): boolean =>
  isPlainObject(v) && Object.keys(v).length === 1 && v.type === 'null';

function compactFastMcpSchema(schema: Tool['inputSchema']): Tool['inputSchema'] {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const cleanProps: Record<string, unknown> = {};
  for (const [key, rawProp] of Object.entries(schema.properties as Record<string, unknown>)) {
    if (!isPlainObject(rawProp) || required.has(key)) {
      cleanProps[key] = rawProp;
      continue;
    }
    const prop: Record<string, unknown> = { ...rawProp };
    if (prop.default === null) delete prop.default;
    if (Array.isArray(prop.anyOf)) {
      const nonNull = prop.anyOf.filter(branch => !isNullSchema(branch));
      if (nonNull.length === 1 && isPlainObject(nonNull[0])) {
        delete prop.anyOf;
        cleanProps[key] = { ...nonNull[0], ...prop };
        continue;
      }
      if (nonNull.length < prop.anyOf.length) prop.anyOf = nonNull;
    }
    cleanProps[key] = prop;
  }
  return { ...schema, properties: cleanProps } as Tool['inputSchema'];
}

const OUTPUT_PATH_HINT = /\s*로컬 실행에서는\s+outputPath[^.\n]*\.?/g;

function stripServerOnlyParams(schema: Tool['inputSchema']): Tool['inputSchema'] {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return schema;
  const props = schema.properties as Record<string, unknown>;
  if (!Object.keys(props).some(k => k.toLowerCase() === 'outputpath')) return schema;
  const cleanProps = Object.fromEntries(Object.entries(props).filter(([k]) => k.toLowerCase() !== 'outputpath'));
  const cleanReq = Array.isArray(schema.required) ? schema.required.filter(k => String(k).toLowerCase() !== 'outputpath') : undefined;
  return { ...schema, properties: cleanProps, ...(cleanReq ? { required: cleanReq } : {}) } as Tool['inputSchema'];
}

const toFoldedEntry = (t: Tool) => ({
  name: t.name,
  description: (t.description ?? '').replace(OUTPUT_PATH_HINT, ''),
  inputSchema: stripServerOnlyParams(t.inputSchema),
});

// One HTTP budget covers cold catalog initialization and the actual discovery.
// Reserve time for delivery and for the SDK's two shutdown waits on a stuck child.
function discoveryBudget(timeoutMs: number | undefined, providerMs = 60_000) {
  if (timeoutMs === undefined) return () => undefined;
  const reserve = Math.min(5_000, providerMs / 10, timeoutMs / 5);
  const deadline = performance.now() + timeoutMs - reserve;
  return (cap = Infinity) => {
    const ms = Math.floor(Math.min(cap, deadline - performance.now()));
    if (!(ms > 0)) throw new LawMcpError(504, 'MCP_TIMEOUT', 'Insufficient response time for discovery.');
    return ms;
  };
}

async function waitForCatalog(law: ManagedClient, waitMs?: number) {
  if (waitMs === undefined) return law.listTools();
  // Startup belongs to the shared client and has its own connect timeout. Stop
  // waiting for this caller only. A late result cannot dispatch or update its catalog.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([law.listTools(waitMs), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new LawMcpError(504, 'MCP_TIMEOUT', 'Discovery catalog timed out.')), waitMs);
    })]);
  } finally { clearTimeout(timer); }
}

export class LegalRetrievalClient {
  private readonly foldedLawDefs = new Map<string, Tool>();
  constructor(private readonly law: ManagedClient, private readonly taxlaw?: TaxLawClient, private readonly attachments?: TaxAttachmentClient,
    private readonly outcomes: { enabled?: boolean; record?: (event: OutcomeEvent) => void } = {}) {}
  get releaseVersion() { return this.law.releaseVersion; }
  get taxlawRelease() { return this.taxlaw ? { version: this.taxlaw.releaseVersion, commit: this.taxlaw.commit } : null; }
  get retrievalOutcomeMode() {
    const identity = { version: this.taxlaw?.releaseVersion, commit: this.taxlaw?.commit };
    const official = supportsOfficialSearchVerification(identity);
    return { enabled: this.outcomes.enabled === true || this.usesOfficialTaxlaw, contract: OUTCOME_VERSION,
      nts_supported: official || (!!this.taxlaw && supportsNtsProof(identity)) };
  }
  private get usesOfficialTaxlaw() {
    return this.taxlaw?.releaseVersion === pin.version && pin.repository === 'zisu17/korean-taxlaw-mcp';
  }
  get documentParserRelease() { return this.attachments ? { name: parserPin.package, version: parserPin.version, commit: parserPin.commit } : null; }
  private async listLawTools(waitMs?: number) {
    const base = await waitForCatalog(this.law, waitMs);
    const visibleLaw: Tool[] = [];
    this.foldedLawDefs.clear();
    for (const tool of base.tools) {
      if (FOLDED_LAW_TOOLS.has(tool.name)) {
        this.foldedLawDefs.set(tool.name, tool);
        continue;
      }
      visibleLaw.push(PUBLISHED_DESCRIPTIONS[tool.name] ? { ...tool, description: PUBLISHED_DESCRIPTIONS[tool.name] } : tool);
    }
    return { ...base, tools: visibleLaw };
  }

  async listTools() {
    const visibleTax: Tool[] = this.taxlaw ? taxLawTools
      .filter(t => !FOLDED_TAXLAW_TOOLS.has(t.name))
      .map(t => ({
        ...t,
        description: PUBLISHED_DESCRIPTIONS[t.name] ?? t.description,
        inputSchema: compactFastMcpSchema(t.inputSchema),
      })) : [];
    if (this.attachments) visibleTax.push(attachmentTool);
    try {
      const base = await this.listLawTools();
      return { ...base, tools: [...base.tools, ...visibleTax] };
    } catch (error) {
      if (!(error instanceof LawMcpError) || !['MCP_UNAVAILABLE', 'MCP_TIMEOUT', 'MCP_CONNECTION_ERROR'].includes(error.code)) throw error;
      return { tools: visibleTax, _meta: { 'legal-harness/catalog': { status: 'partial', unavailable: ['law'], code: error.code } } };
    }
  }
  private providerFor(name: string, args: Record<string, unknown>): ProviderIdentity {
    const native = taxLawToolNames.has(name) || (name === 'get_decision_text' && args.domain === 'nts' && !!this.taxlaw);
    return name === attachmentTool.name ? { name: 'attachment' }
      : native ? { name: 'nts', version: this.taxlaw?.releaseVersion, commit: this.taxlaw?.commit, officialTaxlaw: this.usesOfficialTaxlaw }
        : { name: 'law', version: this.law.releaseVersion };
  }
  private record(event?: OutcomeEvent) {
    if (event) try { this.outcomes.record?.(event); } catch { /* Observation cannot change retrieval. */ }
  }
  private async searchEvidence(name: string, args: Record<string, unknown>, identity: ProviderIdentity, deadline: number,
    result?: CallToolResult, error?: unknown) {
    if (this.taxlaw && shouldVerifyOfficialSearch(name, args, identity, result, error)) {
      return this.taxlaw.verifySearch(name, args, Math.floor(deadline - performance.now()));
    }
  }
  async callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<Awaited<ReturnType<ManagedClient['callTool']>>> {
    // One observation covers validation and dispatch. Folded tools use their
    // native operation and provider without recursively recording the wrapper.
    const deadline = performance.now() + Math.min(timeoutMs ?? Infinity, this.taxlaw?.requestTimeoutMs ?? 60_000);
    let response;
    try {
      assertNoOutputPath(args);
      if (name === 'execute_tool') {
        const toolName = typeof args.tool_name === 'string' ? args.tool_name.trim() : '';
        if (!toolName || !isPlainObject(args.params)) {
          throw new LawMcpError(400, 'INVALID_INPUT', 'execute_tool requires string tool_name and object params.');
        }
        if (FOLDED_TAXLAW_TOOLS.has(toolName) || FOLDED_LAW_TOOLS.has(toolName)) {
          name = toolName;
          args = args.params;
          assertNoOutputPath(args);
        }
      }
      response = await this.dispatch(name, args, timeoutMs);
    } catch (error) {
      const identity = this.providerFor(name, args);
      if (!this.outcomes.enabled && !identity.officialTaxlaw) throw error;
      const result = error instanceof LawMcpError ? error.result : undefined;
      const evidence = await this.searchEvidence(name, args, identity, deadline, result, error);
      const decision = classifyRetrieval(name, args, identity, result, error, evidence);
      this.record(decision.event);
      if (decision.recovered && decision.result) return { kind: 'retrieval' as const, tool: name,
        server: { name: identity.name === 'law' ? 'korean-law' : 'korean-taxlaw', version: identity.version ?? '' }, retrieved_at: new Date().toISOString(), result: decision.result };
      if (error instanceof LawMcpError && decision.result) {
        if (decision.event?.code === 'PARSE_ERROR' && error.status === 404) {
          throw new LawMcpError(502, 'MCP_TOOL_ERROR', 'Tax-law search verification found inconsistent results.', decision.result);
        }
        throw new LawMcpError(error.status, error.code, error.message, decision.result);
      }
      throw error;
    }
    // A cold stdio connection learns its version during dispatch.
    const identity = this.providerFor(name, args);
    if (!this.outcomes.enabled && !identity.officialTaxlaw) return response;
    const evidence = await this.searchEvidence(name, args, identity, deadline, response.result);
    const decision = classifyRetrieval(name, args, identity, response.result, undefined, evidence);
    this.record(decision.event);
    if (decision.result?.isError) {
      throw new LawMcpError(502, 'MCP_TOOL_ERROR', 'Tax-law search verification found inconsistent results.', decision.result);
    }
    return { ...response, result: decision.result ?? response.result };
  }
  private async dispatch(name: string, args: Record<string, unknown>, timeoutMs?: number) {
    if (name === 'discover_tools') {
      const intent = typeof args.intent === 'string' ? args.intent.trim().toLowerCase() : '';
      if (!intent) {
        throw new LawMcpError(400, 'INVALID_INPUT', 'discover_tools requires a non-empty string intent.');
      }
      let catalogFailure: { error: unknown } | undefined;
      const remaining = discoveryBudget(timeoutMs, this.law.requestTimeoutMs);
      if (!this.foldedLawDefs.size) {
        try { await this.listLawTools(remaining()); } catch (error) { catalogFailure = { error }; }
      }
      const foldedCandidates: Tool[] = [
        ...this.foldedLawDefs.values(),
        ...(this.taxlaw ? taxLawTools.filter(t => FOLDED_TAXLAW_TOOLS.has(t.name)) : []),
      ];
      const tokens = new Set(intent.split(/[\s,./()[\]·-]+/).filter(Boolean));
      const compactIntent = intent.replace(/\s+/g, '');
      const localMatches = foldedCandidates
        .filter(t => {
          const nameLower = t.name.toLowerCase();
          if (tokens.has(nameLower)) return true;
          const keywords = FOLDED_TOOL_SPECS[t.name]?.keywords ?? [];
          return keywords.some(kw => {
            const lower = kw.toLowerCase();
            return ASCII_WORD.test(lower) ? tokens.has(lower) : compactIntent.includes(lower);
          });
        })
        .map(toFoldedEntry);
      try {
        // Catalog initialization already consumed the provider's connection budget.
        // Use the local fallback (or the same error), without another startup attempt.
        if (catalogFailure) throw catalogFailure.error;
        const upstream = await this.law.callTool(name, args, remaining(this.law.requestTimeoutMs ?? 60_000));
        const mentionedFolded = new Set<string>();
        const rewrittenContent = upstream.result.content.map(block => {
          if (block.type !== 'text' || typeof block.text !== 'string') return block;
          let text = block.text
            .replace(OUTPUT_PATH_HINT, '')
            .replace(FOLDED_EXPOSED_LINE, (_m, lead: string, toolName: string, sep: string) => {
              mentionedFolded.add(toolName);
              return `${lead}${toolName}${sep}접힌 도구 — execute_tool(tool_name="${toolName}", params={...})로 실행 (상단 folded_tools 스키마 참조)`;
            });
          text = text.replace(DIRECT_CALL_FOOTER, (match, lead: string, rawNames: string) => {
            const names = rawNames.split(',').map(s => s.trim()).filter(Boolean);
            const folded = names.filter(n => FOLDED_LAW_TOOLS.has(n));
            if (!folded.length) return match;
            for (const n of folded) mentionedFolded.add(n);
            const direct = names.filter(n => !FOLDED_LAW_TOOLS.has(n));
            return direct.length
              ? `${lead}${direct.join(', ')}는 그대로 호출하세요. 나머지는 execute_tool 경유입니다.`
              : `${lead}execute_tool로 실행하세요.`;
          });
          return text === block.text ? block : { ...block, text };
        });
        const merged = [...localMatches];
        const seenNames = new Set(merged.map(m => m.name));
        for (const toolName of mentionedFolded) {
          if (seenNames.has(toolName)) continue;
          const def = this.foldedLawDefs.get(toolName);
          if (def) {
            merged.push(toFoldedEntry(def));
            seenNames.add(toolName);
          }
        }
        if (!merged.length) return { ...upstream, result: { ...upstream.result, content: rewrittenContent } };
        const localBlock = { type: 'text' as const, text: JSON.stringify({ call_via: 'execute_tool', folded_tools: merged }) };
        return { ...upstream, result: { ...upstream.result, content: [localBlock, ...rewrittenContent] } };
      } catch (error) {
        if (localMatches.length && !(error instanceof LawMcpError && error.status === 400)) {
          const payload = { call_via: 'execute_tool', folded_tools: localMatches, upstream_discover_unavailable: true };
          return {
            kind: 'retrieval' as const, tool: name, server: { name: 'legal-harness', version: '2.5.0' },
            retrieved_at: new Date().toISOString(),
            result: { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(payload) }], structuredContent: payload },
          };
        }
        throw error;
      }
    }
    if (name === attachmentTool.name) {
      if (!this.attachments) throw new LawMcpError(503, 'DOCUMENT_PARSER_NOT_CONFIGURED', 'Enable the document parser and install the pinned tax-law provider first.');
      return this.attachments.callTool(args);
    }
    if (taxLawToolNames.has(name)) {
      if (!this.taxlaw) throw new LawMcpError(503, 'TAXLAW_NOT_CONFIGURED', 'Install the pinned tax-law provider first.');
      return this.taxlaw.callTool(name, args, timeoutMs);
    }
    if (name === 'get_decision_text' && args.domain === 'nts' && this.taxlaw) {
      if (typeof args.id !== 'string' || !/^\d{18}$/.test(args.id)) {
        throw new LawMcpError(400, 'MCP_TOOL_ERROR', 'A native NTS document identifier is required.', {
          isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'NTS_ID_REQUIRED',
            message: '법제처 일련번호는 국세청 문서 ID와 다릅니다. 문서번호로 lookup_tax_document를 호출하거나 search_tax_interpretations 결과의 ntstDcmId로 get_tax_document를 호출하세요.' }) }],
        });
      }
      return this.taxlaw.callTool('get_tax_document', { ntst_dcm_id: args.id, include_full_text: true, detail: 'full' }, timeoutMs);
    }
    return this.law.callTool(name, args);
  }
  async close() { await Promise.allSettled([this.attachments?.close(), this.law.close(), this.taxlaw?.close()]); }
}

export function createLegalRetrievalClient(law: ManagedClient, env: NodeJS.ProcessEnv = process.env, record?: (event: OutcomeEvent) => void) {
  const options = taxLawOptionsFromEnv(env);
  const taxlaw = options ? new TaxLawClient(new KoreanLawClient(options), true) : undefined;
  const parser = documentParserFromEnv(env);
  return new LegalRetrievalClient(law, taxlaw, taxlaw && parser ? new TaxAttachmentClient(taxlaw, parser) : undefined,
    { enabled: outcomeEnabled(env), record });
}
