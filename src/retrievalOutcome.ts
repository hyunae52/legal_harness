import { readFileSync } from 'node:fs';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { usageFailureCode } from './usageFailures.js';
import { lists, reads, lookups, compounds, outcomeTools, sourceToolLabel } from './sourceAccounting.js';
export { outcomeTools } from './sourceAccounting.js';

export const OUTCOME_META = 'legal-harness/retrieval-outcome';
export const OUTCOME_VERSION = 'retrieval-outcome-v1';
export const NTS_LIST_DEFAULT_LIMIT = 10;
export const OLTA_LIST_DEFAULT_LIMIT = 10;
export const TAXLAW_SEARCH_VERIFIER_TOOL = 'harness_verify_taxlaw_search';
const trustedMetadata = new WeakMap<object, Record<string, unknown>>();
/** Only metadata created at our retrieval boundary may cross error sanitization. */
export const retrievalOutcomeMetadata = (result: object) => trustedMetadata.get(result) ?? {};
export function preserveOutcomeMetadata<T extends object>(diagnostic: T, original: object): T {
  const metadata = trustedMetadata.get(original);
  return metadata ? { ...diagnostic, _meta: metadata } : diagnostic;
}
export const outcomes = ['found', 'empty_confirmed', 'page_out_of_range', 'document_unresolved',
  'body_unavailable', 'partial', 'failed', 'unclassified'] as const;
export type RetrievalOutcome = typeof outcomes[number];
export type RetrievalOperation = 'list_search' | 'exact_lookup' | 'body_read' | 'compound';
export interface ProviderIdentity { name: 'nts' | 'law' | 'attachment'; version?: string; commit?: string; officialTaxlaw?: boolean }
const contracts = JSON.parse(readFileSync(new URL('../upstreams/search-outcome-contracts.json', import.meta.url), 'utf8')) as {
  law: { version: string };
  officialTaxlaw: { version: string; commit: string; localEmptySignal: boolean };
  olta: { version: string; commit: string };
  nts: { version: string; commit: string; contract: string; schema: string };
};
export const LAW_EMPTY_CONFIRMED_VERSION = contracts.law.version;
export const TAXLAW_EMPTY_CONFIRMED_VERSION = contracts.olta.version;
export const TAXLAW_OFFICIAL_VERSION = contracts.officialTaxlaw.version;
const stableSemver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const parseSemver = (value?: string) => (value && stableSemver.test(value) ? value.split('.').map(Number) : undefined);
const minLawVersion = parseSemver(LAW_EMPTY_CONFIRMED_VERSION)!;
export const supportsLawEmpty = (version?: string) => {
  const v = parseSemver(version);
  return !!v && v[0] === minLawVersion[0] && (v[1] > minLawVersion[1] || (v[1] === minLawVersion[1] && v[2] >= minLawVersion[2]));
};
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
export const outcomeEnabled = (env: NodeJS.ProcessEnv) => env.TAXLAB_SEARCH_OUTCOME_V1 === 'true';
export const supportsNtsProof = (provider: { version?: string; commit?: string }) =>
  provider.version === contracts.nts.version && provider.commit === contracts.nts.commit;
export const supportsLocalEmpty = (provider: { version?: string; commit?: string }) =>
  provider.version === contracts.olta.version && provider.commit === contracts.olta.commit;
export const supportsOfficialSearchVerification = (provider: { version?: string; commit?: string }) =>
  provider.version === contracts.officialTaxlaw.version && provider.commit === contracts.officialTaxlaw.commit;

export function retrievalOperation(name: string, args: Record<string, unknown>): RetrievalOperation | undefined {
  if (lookups.has(name)) return 'exact_lookup';
  if (reads.has(name)) return 'body_read';
  if (compounds.has(name)) return 'compound';
  if (!lists.has(name)) return undefined;
  if (['document_number', 'case_number'].some(key => typeof args[key] === 'string' && args[key].trim())) return 'exact_lookup';
  if (name === 'search_decisions' && object(args.options).includeText) return 'compound';
  if (name === 'search_decisions' && object(args.options).caseNumber) return 'exact_lookup';
  return 'list_search';
}
// The NTS server delegates its two numbered searches to lookup_tax_document.
export function isNtsDocumentRead(name: string, args: Record<string, unknown>): boolean {
  return name === 'lookup_tax_document' || name === 'get_tax_document'
    || ((name === 'search_tax_interpretations' || name === 'search_tax_decisions')
      && retrievalOperation(name, args) === 'exact_lookup');
}
/** The ordinary source action excludes the separate special and maintenance lists. */
export function ordinaryNtsList(name: string, args: Record<string, unknown>): boolean {
  const allowed = new Set(['query', 'type', 'law', 'article', 'match', 'exclude', 'tax_type', 'date_from', 'date_to', 'date_basis', 'sort', 'page', 'limit', 'brief',
    ...(name === 'search_tax_interpretations' ? ['document_number'] : ['case_number', 'result', 'attribution_year', 'attachment_status'])]);
  return retrievalOperation(name, args) === 'list_search' && Object.keys(args).every(key => allowed.has(key))
    && ((name === 'search_tax_interpretations' && ['all', 'advance', 'written', 'advisory', 'notice_written'].includes(String(args.type ?? 'all')))
      || (name === 'search_tax_decisions' && ['all', 'pre_assessment', 'objection', 'review', 'tribunal', 'court', 'constitutional'].includes(String(args.type ?? 'all'))));
}
/** Narrow consumer scope: ignored options and compound/exact lookups cannot certify a list. */
export function ordinaryLawList(name: string, args: Record<string, unknown>): boolean {
  const options = object(args.options), display = args.display ?? 20;
  return name === 'search_decisions' && retrievalOperation(name, args) === 'list_search'
    && ['precedent', 'interpretation', 'tax_tribunal', 'constitutional', 'admin_appeal', 'appeal_review', 'acr_special'].includes(String(args.domain))
    && Object.keys(args).every(key => ['domain', 'query', 'page', 'display', 'sort', 'options'].includes(key))
    && typeof args.query === 'string' && args.query.trim().length > 0 && (args.page ?? 1) === 1
    && Number.isSafeInteger(display) && Number(display) >= 1 && Number(display) <= 100
    && (args.sort === undefined || ['lasc', 'ldes', 'dasc', 'ddes', 'nasc', 'ndes'].includes(String(args.sort)))
    && (args.options === undefined || args.options === options)
    && Object.keys(options).every(key => args.domain === 'precedent' && ['court', 'search'].includes(key))
    && (options.court === undefined || (typeof options.court === 'string' && options.court.trim().length > 0))
    && (options.search === undefined || [1, 2, '1', '2', 'both'].includes(options.search as string | number));
}
/** The compact OLTA marker only covers ordinary first-page searches. */
export function ordinaryLocalList(name: string, args: Record<string, unknown>): boolean {
  const limit = args.limit ?? OLTA_LIST_DEFAULT_LIMIT;
  const types = name === 'search_local_tax_interpretations' ? ['all', 'mois', 'moleg']
    : name === 'search_local_tax_decisions' ? ['all', 'tribunal', 'audit', 'court', 'constitutional'] : [];
  return retrievalOperation(name, args) === 'list_search' && types.includes(String(args.type ?? 'all'))
    && Object.keys(args).every(key => ['query', 'type', 'tax_type', 'date_from', 'date_to', 'page', 'limit'].includes(key))
    && (args.page ?? 1) === 1 && Number.isSafeInteger(limit) && Number(limit) >= 1 && Number(limit) <= 50;
}

const localTypes: Record<string, Record<string, string[]>> = {
  search_local_tax_interpretations: { all: ['interpretation', 'moleg'], mois: ['interpretation'], moleg: ['moleg'], local_gov: ['local_gov'] },
  search_local_tax_decisions: { all: ['tribunal', 'audit', 'court', 'constitutional'],
    tribunal: ['tribunal'], audit: ['audit'], court: ['court'], constitutional: ['constitutional'] },
};
const ntsTypes: Record<string, Record<string, string[]>> = {
  search_tax_interpretations: { all: ['01', '02', '03', '04'], advance: ['01'], written: ['02'], advisory: ['03'], notice_written: ['04'] },
  search_tax_decisions: { all: ['05', '06', '07', '08', '09', '10'], pre_assessment: ['05'], objection: ['06'], review: ['07'],
    tribunal: ['08'], court: ['09'], constitutional: ['10'] },
};

export function officialSearchRequiresOutcome(name: string, args: Record<string, unknown>) {
  return (Object.hasOwn(ntsTypes, name) || Object.hasOwn(localTypes, name)) && retrievalOperation(name, args) === 'list_search';
}

function firstPageLocalKinds(name: string, args: Record<string, unknown>) {
  if (!Object.hasOwn(localTypes, name) || retrievalOperation(name, args) !== 'list_search'
    || (args.page ?? 1) !== 1 || Object.keys(args).some(key =>
      !['query', 'type', 'tax_type', 'date_from', 'date_to', 'sort', 'page', 'limit', 'document_number', 'case_number'].includes(key))) return;
  const type = String(args.type ?? 'all');
  if (Object.hasOwn(localTypes[name], type)) return localTypes[name][type];
}

function isListNotFound(result?: CallToolResult, error?: unknown) {
  const data = object(result?.structuredContent);
  return result?.isError === true && data.ok === false && object(data.error).code === 'NOT_FOUND'
    && usageFailureCode(error ?? result, error !== undefined) === 'NOT_FOUND';
}

function hasLocalEmptySignal(result?: CallToolResult) {
  const data = object(result?.structuredContent), detail = object(object(data.error).detail);
  return detail.emptyConfirmed === true && !data.unresolvedTaxTypes && !detail.unresolvedTaxTypes
    && data.total === undefined && data.items === undefined && detail.items === undefined
    && (detail.total === undefined || detail.total === 0);
}

export function shouldVerifyOfficialSearch(name: string, args: Record<string, unknown>, provider: ProviderIdentity,
  result?: CallToolResult, error?: unknown) {
  if (provider.name !== 'nts' || !supportsOfficialSearchVerification(provider)) return false;
  const failed = error !== undefined || result?.isError === true, notFound = isListNotFound(result, error);
  if (firstPageLocalKinds(name, args)) return notFound && !(contracts.officialTaxlaw.localEmptySignal && hasLocalEmptySignal(result));
  return ordinaryNtsList(name, args) && result !== undefined && (!failed || notFound) && !result.structuredContent?.unresolvedTaxTypes;
}

const wholeCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function verifiedCounts(rows: unknown, kinds: string[], field: 'kind' | 'code', sparse = false) {
  if (!Array.isArray(rows) || rows.length > kinds.length || (!sparse && rows.length !== kinds.length)) return;
  const counts = new Map<string, number>();
  for (const row of rows) {
    const item = object(row), kind = item[field], count = item.count;
    if (typeof kind !== 'string' || !kinds.includes(kind) || !wholeCount(count) || counts.has(kind)) return;
    counts.set(kind, count);
  }
  return counts;
}

function validateOfficialList(name: string, args: Record<string, unknown>, result: CallToolResult | undefined,
  error: unknown, rawEvidence: unknown): { status: RetrievalOutcome; total?: number } | undefined {
  if (!officialSearchRequiresOutcome(name, args)) return;
  const local = Object.hasOwn(localTypes, name), notFound = isListNotFound(result, error);
  if (local && !notFound) {
    if (error !== undefined || result?.isError === true) return;
    const data = object(result?.structuredContent), page = args.page ?? 1, limit = args.limit ?? OLTA_LIST_DEFAULT_LIMIT;
    if (!wholeCount(data.total) || !Array.isArray(data.items) || !wholeCount(page) || page < 1 || !wholeCount(limit) || limit < 1) return;
    if (data.items.length > Math.min(limit, Math.max(0, data.total - (page - 1) * limit))) return { status: 'failed' };
    const kinds = firstPageLocalKinds(name, args);
    if (kinds && data.countsByKind !== undefined) {
      const counts = verifiedCounts(data.countsByKind, kinds, 'kind');
      if (!counts || [...counts.values()].reduce((sum, count) => sum + count, 0) !== data.total) return { status: 'failed' };
      const shown = new Map<unknown, number>();
      for (const row of data.items) {
        const kind = object(row).kind, count = (shown.get(kind) ?? 0) + 1;
        if (typeof kind !== 'string' || count > (counts.get(kind) ?? 0)) return { status: 'failed' };
        shown.set(kind, count);
      }
    }
    return;
  }
  if (local && contracts.officialTaxlaw.localEmptySignal && firstPageLocalKinds(name, args) && hasLocalEmptySignal(result)) {
    return { status: 'empty_confirmed', total: 0 };
  }
  const evidence = object(rawEvidence);
  if (evidence.status === 'mismatch') return { status: 'failed' };
  const kinds = local ? firstPageLocalKinds(name, args) : ordinaryNtsList(name, args) ? ntsTypes[name][String(args.type ?? 'all')] : undefined;
  const page = args.page ?? 1, limit = args.limit ?? (local ? OLTA_LIST_DEFAULT_LIMIT : NTS_LIST_DEFAULT_LIMIT);
  const total = evidence.total, ids = evidence.ids;
  if (evidence.status !== 'checked' || !kinds || !wholeCount(page) || page < 1 || !wholeCount(limit) || limit < 1
    || limit > (local ? 50 : 100) || !wholeCount(total) || evidence.page !== page || evidence.limit !== limit || !Array.isArray(ids)
    || ids.length > limit || !ids.every(id => typeof id === 'string' && /^[0-9]{18}$/.test(id))) {
    return;
  }
  const counts = verifiedCounts(evidence.counts, kinds, 'kind');
  if (!counts) return;
  if ([...counts.values()].reduce((sum, count) => sum + count, 0) !== total) return { status: 'failed' };
  const data = object(result?.structuredContent), detail = object(object(data.error).detail);
  if (data.unresolvedTaxTypes || detail.unresolvedTaxTypes) return { status: 'partial' };
  const offset = (page - 1) * limit, expected = Math.min(limit, Math.max(0, total - offset));
  if (ids.length > expected) return { status: 'failed' };
  if (notFound) {
    if (ids.length || (detail.total !== undefined && detail.total !== total) || (detail.page !== undefined && detail.page !== page)
      || (detail.limit !== undefined && detail.limit !== limit) || data.total !== undefined || data.items !== undefined || detail.items !== undefined) {
      return { status: 'failed' };
    }
    if (total === 0 && page === 1) return { status: 'empty_confirmed', total };
    if (!local && total > 0 && offset >= total && detail.total === total && detail.page === page && detail.limit === limit) {
      return { status: 'page_out_of_range', total };
    }
    return { status: 'partial' };
  }
  if (error !== undefined || result?.isError === true) return;
  const primaryCounts = verifiedCounts(data.countsByDocClass, kinds, 'code', true);
  if (data.total !== total || data.page !== page || data.limit !== limit || !Array.isArray(data.items) || !primaryCounts
    || kinds.some(kind => (primaryCounts.get(kind) ?? 0) !== counts.get(kind))) return { status: 'failed' };
  if (data.items.length !== ids.length || data.items.some((row, index) => object(row).ntstDcmId !== ids[index])) return { status: 'failed' };
  return { status: total > 0 && ids.length === expected && ids.length > 0 && new Set(ids).size === ids.length ? 'found' : 'partial' };
}
export interface OutcomeEvent {
  tool: string; operation: RetrievalOperation; outcome: RetrievalOutcome;
  provider: ProviderIdentity['name']; provider_version: string; code: string;
}
export interface OutcomeDecision { event?: OutcomeEvent; result?: CallToolResult; recovered: boolean }

/** Bounded, synchronous classification of an already obtained response. No I/O or retries. */
export function classifyRetrieval(name: string, args: Record<string, unknown>, provider: ProviderIdentity,
  result?: CallToolResult, error?: unknown, evidence?: unknown): OutcomeDecision {
  const operation = retrievalOperation(name, args);
  if (!operation) return { result, recovered: false };
  const data = object(result?.structuredContent), failed = error !== undefined || result?.isError === true;
  let code = failed ? usageFailureCode(error ?? result, error !== undefined) : 'NONE';
  let outcome: RetrievalOutcome = 'unclassified', recovered = false;
  if (code === 'DETAIL_NOT_AVAILABLE') outcome = 'body_unavailable';
  else if (['NOT_FOUND', 'LAW_NOT_FOUND'].includes(code) && ['exact_lookup', 'body_read'].includes(operation)) outcome = 'document_unresolved';
  else if (code === 'LOOKUP_INCOMPLETE') outcome = 'partial';
  else if (failed && !['NOT_FOUND', 'LAW_NOT_FOUND', 'MCP_TOOL_ERROR', 'UNCLASSIFIED_ERROR', 'UNCLASSIFIED_EXCEPTION'].includes(code)) outcome = 'failed';
  const documentScope = object(object(result?._meta)['legal-harness/taxlaw']).body_scope;
  if (!failed && ['exact_lookup', 'body_read'].includes(operation)) {
    if (documentScope === 'provided') outcome = 'found';
    if (documentScope === 'partial' || documentScope === 'unavailable') outcome = 'partial';
  }
  const ordinary = ordinaryNtsList(name, args) && provider.name === 'nts' && supportsNtsProof(provider);
  const proof = object(failed ? object(object(data.error).detail).searchProof : data.searchProof);
  // Match the pinned public tools' default without changing transmitted arguments.
  const page = args.page ?? 1, limit = args.limit ?? NTS_LIST_DEFAULT_LIMIT;
  const valid = ordinary && proof.contract === contracts.nts.contract && proof.schema === contracts.nts.schema
    && proof.operation === 'list_search' && Number.isSafeInteger(page) && Number(page) > 0
    && Number.isSafeInteger(limit) && Number(limit) > 0 && Number(limit) <= 100
    && proof.page === page && proof.limit === limit && Number.isSafeInteger(proof.total) && Number(proof.total) >= 0
    && Number.isSafeInteger(proof.returned) && Number(proof.returned) >= 0 && Number(proof.returned) <= Number(limit)
    && typeof proof.scope_verified === 'boolean';
  if (valid && (!failed || (code === 'NOT_FOUND' && data.ok === false && object(data.error).code === 'NOT_FOUND'))) {
    const total = Number(proof.total), returned = Number(proof.returned), expected = Math.min(Number(limit), Math.max(0, total - (Number(page) - 1) * Number(limit)));
    if (proof.status === 'partial' || proof.scope_verified === false) outcome = 'partial';
    else if (proof.scope_verified === true && !data.unresolvedTaxTypes) {
      if (failed && returned === 0 && total === 0 && page === 1 && proof.status === 'empty_confirmed') outcome = 'empty_confirmed';
      else if (failed && returned === 0 && total > 0 && (Number(page) - 1) * Number(limit) >= total
        && proof.status === 'page_out_of_range') outcome = 'page_out_of_range';
      else if (!failed && returned > 0 && returned === expected && proof.status === 'found' && data.total === total
        && data.page === page && data.limit === limit && Array.isArray(data.items) && data.items.length === returned) outcome = 'found';
    }
    if (outcome === 'empty_confirmed' || outcome === 'page_out_of_range') {
      const payload = { domain: name === 'search_tax_interpretations' ? 'interpretation' : 'decision', total, page, limit, items: [],
        message: outcome === 'empty_confirmed' ? '이 검색 조건과 국세청 자료원에서 검색 결과가 0건입니다.' : '요청한 페이지가 마지막 결과 페이지 이후입니다.',
        guardrail: '이 결과는 해당 검색 범위의 목록 조회 결과입니다. 다른 자료원의 부존재, 앞 페이지 확인, 연구 완료 또는 법률 결론의 확정을 뜻하지 않습니다.' };
      result = { isError: false, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
      recovered = true;
    }
  }
  const localDetail = object(object(data.error).detail);
  if (provider.name === 'nts' && supportsLocalEmpty(provider) && ordinaryLocalList(name, args)
    && result?.isError === true && code === 'NOT_FOUND' && data.ok === false && object(data.error).code === 'NOT_FOUND'
    && localDetail.emptyConfirmed === true && !data.unresolvedTaxTypes && !localDetail.unresolvedTaxTypes
    && data.total === undefined && data.items === undefined && localDetail.items === undefined
    && (localDetail.total === undefined || localDetail.total === 0)) {
    const payload = { taxLevel: 'local', domain: name === 'search_local_tax_interpretations' ? 'interpretation' : 'decision',
      total: 0, page: 1, limit: args.limit ?? OLTA_LIST_DEFAULT_LIMIT, items: [],
      message: '이 검색 조건과 지방세법령정보시스템 자료원에서 확인된 검색 결과가 0건입니다.',
      guardrail: '해당 호출 범위만 뜻합니다. 다른 자료원의 부존재, 연구 완료 또는 법률 결론의 확정을 뜻하지 않습니다.' };
    result = { isError: false, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
    outcome = 'empty_confirmed'; recovered = true;
  }
  if (provider.name === 'law' && supportsLawEmpty(provider.version) && ordinaryLawList(name, args)
    && result?.isError === true && code === 'NOT_FOUND' && result._meta?.emptyConfirmed === true
    && result.structuredContent === undefined) {
    const payload = { domain: args.domain, total: 0, page: 1, limit: args.display ?? 20, items: [],
      message: '이 검색 조건과 국가법령정보센터 자료원에서 확인된 검색 결과가 0건입니다.',
      guardrail: '해당 호출 범위만 뜻합니다. 다른 자료원의 부존재, 연구 완료 또는 법률 결론의 확정을 뜻하지 않습니다.' };
    result = { isError: false, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
    outcome = 'empty_confirmed'; recovered = true;
  }
  const verifiedOfficial = provider.name === 'nts' && supportsOfficialSearchVerification(provider);
  const official = provider.name === 'nts' && (verifiedOfficial || provider.officialTaxlaw === true);
  const validation = verifiedOfficial ? validateOfficialList(name, args, result, error, evidence) : undefined;
  if (validation) {
    outcome = validation.status;
    if (outcome === 'failed') {
      code = 'PARSE_ERROR';
      const payload = { ok: false, error: { code, message: '세법 검색의 원천 건수, 목록 또는 조회 범위가 일치하지 않습니다.' } };
      result = { isError: true, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
    }
    if (outcome === 'empty_confirmed' || outcome === 'page_out_of_range') {
      const local = Object.hasOwn(localTypes, name);
      const payload = { ...(local ? { taxLevel: 'local' } : {}), domain: name.endsWith('interpretations') ? 'interpretation' : 'decision',
        total: validation.total, page, limit, items: [],
        message: outcome === 'page_out_of_range' ? '요청한 페이지가 마지막 결과 페이지 이후입니다.'
          : local ? '이 검색 조건과 지방세법령정보시스템 자료원에서 확인된 검색 결과가 0건입니다.'
            : '이 검색 조건과 국세청 자료원에서 확인된 검색 결과가 0건입니다.',
        guardrail: '해당 호출 범위만 뜻합니다. 다른 자료원의 부존재, 연구 완료 또는 법률 결론의 확정을 뜻하지 않습니다.' };
      result = { isError: false, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
      recovered = true;
    }
  }
  if (official && officialSearchRequiresOutcome(name, args) && !recovered
    && code === 'NOT_FOUND' && isListNotFound(result, error)) {
    const payload = { ok: false, error: { code, message: '요청 범위의 검색 결과와 건수를 확인하지 못했습니다.' } };
    result = { isError: true, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
  }
  // Keep wrapper metadata conservative, but count only the same allowlisted
  // source tools as the morning report. Never persist arbitrary wrapper input.
  const tool = sourceToolLabel(name, args);
  const event: OutcomeEvent | undefined = outcomeTools.has(tool) ? { tool, operation, outcome, provider: provider.name,
    provider_version: provider.name === 'nts' && (verifiedOfficial || supportsNtsProof(provider) || supportsLocalEmpty(provider)) ? provider.version!
      : provider.name === 'law' && supportsLawEmpty(provider.version) ? provider.version! : 'unsupported', code } : undefined;
  if (result) {
    const metadata = { [OUTCOME_META]: { version: OUTCOME_VERSION, operation, status: outcome, ...(official ? { source: 'official-taxlaw' } : {}) } };
    result = { ...result, _meta: { ...result._meta, ...metadata } };
    trustedMetadata.set(result, metadata);
  }
  return { event, result, recovered };
}
