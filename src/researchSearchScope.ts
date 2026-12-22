import { digest } from './contracts.js';
import type { Obligation } from './researchCoverage.js';
import type { ResearchAttempt } from './researchEvidence.js';
import { isNonTaxDecisionDomain } from './researchIdentity.js';
import { isMaintenanceSearch } from './taxMaintenance.js';
import { ordinaryNtsList, retrievalOperation, isNtsDocumentRead, NTS_LIST_DEFAULT_LIMIT, OLTA_LIST_DEFAULT_LIMIT } from './retrievalOutcome.js';

export type SearchFamily = 'court' | 'administrative' | 'adjudication' | 'statute';
export function searchFamily(tool: string, args: Record<string, unknown>): SearchFamily | 'mixed' | 'unknown' {
  if (isNtsDocumentRead(tool, args) || isMaintenanceSearch(tool, args)) return 'unknown';
  if (tool === 'search_law') return 'statute';
  if (tool === 'search_decisions') {
    const domain = args.domain;
    if (domain === 'precedent' || domain === 'constitutional') return 'court';
    if (domain === 'tax_tribunal' || (typeof domain === 'string' && isNonTaxDecisionDomain(domain))) return 'adjudication';
    return 'unknown';
  }
  if (tool === 'search_tax_decisions') return args.type === 'court' ? 'court' : ['review', 'tribunal'].includes(String(args.type)) ? 'adjudication' : 'unknown';
  if (tool === 'search_tax_interpretations') return 'administrative';
  if (tool.startsWith('search_local_tax_') && retrievalOperation(tool, args) === 'list_search') {
    if (tool === 'search_local_tax_interpretations') return 'administrative';
    const type = args.type ?? 'all';
    if (type === 'court' || type === 'constitutional') return 'court';
    if (type === 'tribunal' || type === 'audit') return 'adjudication';
    if (type === 'all') return 'mixed';
  }
  return 'unknown';
}
export const normalizeQuery = (v: unknown) => typeof v === 'string' ? v.normalize('NFKC').trim().replace(/\s+/g, ' ') : '';
/** The same scope selects an obligation, records an observation and identifies an eligible retry.
 * NTS v1 uses the provider's default for list requests only. Keep the legacy 20 when v1 is off. */
export function normalizedSearch(tool: string, args: Record<string, unknown>, verifiedMode = false) {
  const defaultPageSize = tool.startsWith('search_local_tax_') ? OLTA_LIST_DEFAULT_LIMIT
    : verifiedMode && ordinaryNtsList(tool, args) ? NTS_LIST_DEFAULT_LIMIT : 20;
  const keys = ['domain', 'type', 'law', 'article', 'match', 'exclude', 'tax_type', 'date_from', 'date_to', 'date_basis', 'sort', 'options'];
  const filters = Object.fromEntries(keys.filter(k => args[k] !== undefined && args[k] !== null).map(k => [k, args[k]]));
  const query = normalizeQuery(args.query), page = Number(args.page ?? 1), pageSize = Number(args.limit ?? args.display ?? defaultPageSize);
  return { query, filters, page, page_size: pageSize, signature: digest({ tool, query, filters, page, pageSize }) };
}

export const attemptSignature = (attempt: ResearchAttempt) => attempt.search?.signature ?? attempt.search_signature;

export function registerSearch(input: Pick<ResearchAttempt, 'tool' | 'purpose' | 'issue_ids'>, signature: string,
  obligations: Obligation[], attempts: ResearchAttempt[]) {
  // Exhaustion removes the next step and an unproved empty search points it at a
  // broader query. Neither changes which exact scope was required in this revision.
  const prior = attempts.filter(a => a.tool === input.tool && attemptSignature(a) === signature);
  const matches = obligations.filter(o => input.issue_ids.includes(o.issue_id)
    && (o.purpose !== 'counter' || input.purpose === 'counter')
    && ((o.next_step?.tool === input.tool && normalizedSearch(input.tool, o.next_step.arguments).signature === signature)
      || prior.some(a => o.attempt_ids.includes(a.attempt_id) || a.obligation_id === o.obligation_id
        || a.required_obligation_ids?.includes(o.obligation_id))));
  const required = matches[0], issues = [...new Set(matches.map(o => o.issue_id))];
  return {
    search_signature: signature,
    search_scope: required ? 'required' as const : 'exploratory' as const,
    ...(required ? { obligation_id: required.obligation_id, obligation_purpose: required.purpose } : {}),
    ...(matches.length > 1 ? { required_obligation_ids: matches.slice(1).map(o => o.obligation_id) } : {}),
    ...(required && issues.length < input.issue_ids.length ? { required_issue_ids: issues } : {}),
  };
}
