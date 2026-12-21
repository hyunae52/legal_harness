import { digest } from './contracts.js';
import { maxPlanIssues, type Plan, type IssueAnalysisInput } from './researchContracts.js';
import type { ResearchAttempt, ResearchEvidence } from './researchEvidence.js';
import { documentKey, matchesDocumentNumber, type SourceIdentity } from './researchIdentity.js';
import { normalizedSearch, normalizeQuery, type SearchFamily, type SearchHit } from './researchSearch.js';
import { OLTA_LIST_DEFAULT_LIMIT } from './retrievalOutcome.js';

export const coveragePolicy = 'research-v12-coverage-20261221';
export interface Candidate {
  candidate_id: string; key: string; identity: SourceIdentity; title: string; related_laws: string;
  discovered_in: string[]; issue_ids: string[]; first_revision: number; last_revision: number;
  /** Receipt ID → accepted positions in its issue_ids. Raw discoveries are retained separately. */
  accepted_in?: Record<string, number[]>;
  unmapped_issue_ids?: string[];
  state: 'triage_pending' | 'reassessment_required' | 'out_of_current_scope';
  discovery_role?: 'primary' | 'subsequent' | 'exploratory'; statute?: SearchHit['statute'];
  next_article?: string;
  retry_exhausted?: boolean; retry_after_ms?: number;
}
export interface CandidateLedger { candidates: Candidate[]; overflow: boolean }
/** These discoveries open their own follow-up only when adopted as current grounds. */
export const requiresCoreAdoption = (candidate: Candidate) => candidate.discovery_role === 'subsequent' || candidate.discovery_role === 'exploratory';
export function promoteCandidate(candidate: Candidate, purpose: Obligation['purpose'], attempt: ResearchAttempt, issueId: string) {
  const position = attempt.issue_ids.indexOf(issueId);
  const hit = attempt.search?.hits.find(h => h.key === candidate.key);
  if (position < 0 || !hit) return;
  if (candidate.discovery_role === 'exploratory') {
    // An earlier exploratory or rejected page cannot donate its issues or identity.
    candidate.issue_ids = [];
    delete candidate.unmapped_issue_ids;
    candidate.identity = structuredClone(hit.identity);
    candidate.title = hit.title; candidate.related_laws = hit.related_laws;
    if (hit.statute) candidate.statute = hit.statute;
    candidate.discovery_role = 'subsequent';
  } else if (candidate.identity.kind !== hit.identity.kind || candidate.identity.document_number !== hit.identity.document_number) {
    candidate.identity.status = 'conflict';
  }
  if (purpose !== 'subsequent') candidate.discovery_role = 'primary';
  candidate.accepted_in ??= {};
  const positions = candidate.accepted_in[attempt.attempt_id] ??= [];
  if (!positions.includes(position)) positions.push(position);
  bindIssues(candidate, [issueId]);
}
function bindIssues(candidate: Candidate, ids: string[]) {
  if (candidate.state === 'out_of_current_scope') candidate.state = 'reassessment_required';
  candidate.issue_ids = [...new Set([...candidate.issue_ids, ...ids])];
  if (candidate.unmapped_issue_ids) {
    candidate.unmapped_issue_ids = candidate.unmapped_issue_ids.filter(id => !candidate.issue_ids.includes(id));
    if (!candidate.unmapped_issue_ids.length) delete candidate.unmapped_issue_ids;
  }
}
export interface ResearchStep { tool: string; arguments: Record<string, unknown>; purpose: ResearchEvidence['purpose']; issue_ids: string[]; obligation_id: string }
export interface Obligation {
  obligation_id: string; issue_id: string; family: SearchFamily; purpose: 'neutral' | 'counter' | 'subsequent' | 'amendment';
  anchor_key: string; document_key?: string; recipe_id: string;
  channel?: string;
  status: 'not_attempted' | 'failed' | 'partial' | 'completed_with_candidates' | 'completed_no_candidate';
  attempt_ids: string[]; candidate_ids: string[]; next_step: ResearchStep | null; gap?: string;
  retry_exhausted?: boolean; retry_after_ms?: number;
}
export interface Coverage {
  policy_version: string; revision: number; obligations: Obligation[];
  candidates: Candidate[]; incomplete_attempts: ResearchAttempt[]; effective_evidence: ResearchEvidence[];
  resolved_attempts: { attempt_id: string; resolved_by_attempt_id: string }[];
  preparation_gaps: { issue_id: string; code: string }[]; candidate_overflow: boolean;
  exploratory_gaps: ResearchAttempt[];
  retry_after_ms?: number;
}
const maxTransientAttempts = 2;
const transientFailures = new Set(['MCP_TIMEOUT', 'MCP_UNAVAILABLE', 'MCP_CONNECTION_ERROR', 'MCP_AT_CAPACITY',
  'SEARCH_RATE_LIMITED', 'REQUEST_TIMEOUT', 'EXTERNAL_API_ERROR']);
function retryState(attempts: ResearchAttempt[], now: number) {
  // Resource admission failures did not establish a provider failure and can recover.
  const settled = attempts.filter(a => a.status !== 'pending' && !a.capacity_reason), last = settled.at(-1);
  if (!last) return { exhausted: false };
  const transient = transientFailures.has(last.error_code ?? last.search?.error_code ?? '');
  if (settled.length >= (transient ? maxTransientAttempts : 1)) return { exhausted: true };
  const until = Date.parse(last.observed_at ?? '') + (last.search?.retry_after_ms ?? 0);
  return { exhausted: false, ...(Number.isFinite(until) && until > now ? { retry_after_ms: until - now } : {}) };
}
const complete = (o: Obligation) => o.status === 'completed_with_candidates' || o.status === 'completed_no_candidate';
export const isCoverageComplete = complete;
export const isTaxLaw = (name: string) => /^(?:소득세법|법인세법|부가가치세법|상속세 및 증여세법|조세특례제한법|국세기본법|국세징수법|종합부동산세법|지방세법|지방세기본법|지방세특례제한법)(?: 시행령| 시행규칙)?$/.test(name);
const temporaryHomes = (plan: Plan, issue: Plan['issues'][number]) => issue.profile === 'temporary_two_homes'
  || /일시적\s*2주택|마지막\s*2주택/.test(issue.question + (plan.issues.length === 1 ? plan.query : ''));

export function addCandidates(ledger: CandidateLedger, attempt: ResearchAttempt, max = 128): CandidateLedger {
  const next = structuredClone(ledger);
  // Raw hits remain discoverable, but a page alone cannot establish a mandatory
  // candidate. Only a validated sequence can promote these observations.
  const confirmed = attempt.search_scope !== 'exploratory' && attempt.search?.status === 'complete'
    && attempt.search.page === 1 && !attempt.search.has_more;
  for (const hit of attempt.search?.hits ?? []) {
    let current = next.candidates.find(c => c.key === hit.key);
    if (!current) {
      if (next.candidates.length >= max) { next.overflow = true; continue; }
      current = { candidate_id: 'candidate-' + digest(hit.key).slice(0, 24),
        key: hit.key, identity: hit.identity, title: hit.title, related_laws: hit.related_laws, discovered_in: [],
        issue_ids: [], first_revision: attempt.revision, last_revision: attempt.revision, state: 'triage_pending', discovery_role: 'exploratory',
        ...(hit.statute ? { statute: hit.statute } : {}) };
      next.candidates.push(current);
    }
    if (!current.discovered_in.includes(attempt.attempt_id)) current.discovered_in.push(attempt.attempt_id);
    current.last_revision = attempt.revision;
    if (confirmed) {
      for (const id of attempt.required_issue_ids ?? attempt.issue_ids) promoteCandidate(current, attempt.obligation_purpose ?? 'neutral', attempt, id);
    } else if (current.discovery_role === 'exploratory') bindIssues(current, attempt.issue_ids);
  }
  return next;
}
export function carryCandidates(ledger: CandidateLedger, oldPlan: Plan | undefined, plan: Plan, attempts: ResearchAttempt[] = []): CandidateLedger {
  const next = structuredClone(ledger);
  const discoveries = new Map(attempts.map(a => [a.attempt_id, a.issue_ids]));
  const currentQuestions = new Set(plan.issues.map(i => normalizeQuery(i.question)));
  const retainedByQuestion = new Set(oldPlan?.issues.filter(i => currentQuestions.has(normalizeQuery(i.question))).map(i => i.id));
  for (const candidate of next.candidates) {
    const previousIds = [...candidate.issue_ids, ...(candidate.unmapped_issue_ids ?? [])];
    // A dropped issue may return while another issue has stayed in scope.
    const originalIds = new Set(candidate.accepted_in
      ? Object.entries(candidate.accepted_in).flatMap(([id, positions]) => positions.map(i => discoveries.get(id)?.[i]))
      : candidate.discovered_in.flatMap(id => discoveries.get(id) ?? []));
    const mapped = plan.issues.filter(i => previousIds.includes(i.id) || originalIds.has(i.id)
      || oldPlan?.issues.some(old => candidate.issue_ids.includes(old.id) && normalizeQuery(old.question) === normalizeQuery(i.question))).map(i => i.id);
    candidate.state = mapped.length ? 'reassessment_required' : 'out_of_current_scope';
    // Receipts preserve the original IDs. Keep at most one plan's worth of
    // detached aliases, newest first, without accumulating ordinary renames.
    const detached = previousIds.filter(id => !mapped.includes(id) && !originalIds.has(id) && !retainedByQuestion.has(id));
    candidate.issue_ids = mapped;
    if (detached.length) candidate.unmapped_issue_ids = detached.slice(0, maxPlanIssues);
    else delete candidate.unmapped_issue_ids;
  }
  return next;
}
/** Check individual receipts here. A matching version alone does not complete an amendment read. */
export function candidateBody(candidate: Candidate, evidence: ResearchEvidence[]) {
  const statute = candidate.statute;
  return evidence.filter(e => e.identity && (statute
    ? e.tool === 'get_law_text' && e.statute_anchor?.mst === statute.mst && e.statute_anchor.name === statute.name
      && (!statute.effective_date || e.document_version === statute.effective_date)
    : documentKey(e.identity) === candidate.key) && e.body_scope === 'body_returned'
    // Native identity can verify the body match without establishing the authority tier.
    && (e.identity.status === 'observed' || (e.identity.olta && e.identity.status !== 'conflict'))
    && candidate.identity.status !== 'conflict' && matchesDocumentNumber(candidate.identity, e.identity));
}
/** The provider accepts one JO code. Share that read only across issues missing the same article. */
export function candidateRead(candidate: Candidate, evidence: ResearchEvidence[], issueIds = candidate.issue_ids) {
  const bodies = candidateBody(candidate, evidence), statute = candidate.statute;
  const articles = new Set<string>();
  const missing = new Map<string | undefined, string[]>();
  if (!statute) {
    if (!bodies.length) missing.set(undefined, issueIds);
    return { bodies, articles, missing };
  }
  const scoped = bodies.filter(e => e.issue_ids.some(id => issueIds.includes(id)));
  for (const id of issueIds) {
    const required = new Set(evidence.flatMap(e => e.issue_ids.includes(id) && e.body_scope === 'body_returned'
      && e.statute_anchor?.name === statute.name ? e.statute_anchor.articles : []));
    const read = new Set(scoped.flatMap(e => e.issue_ids.includes(id) ? e.statute_anchor!.articles : []));
    if (!required.size) missing.set(undefined, [...(missing.get(undefined) ?? []), id]);
    for (const jo of required) {
      articles.add(jo);
      if (!read.has(jo)) missing.set(jo, [...(missing.get(jo) ?? []), id]);
    }
  }
  return { bodies: scoped, articles, missing };
}
function bodyRequest(candidate: Candidate, issueIds: string[], article?: string): Omit<ResearchStep, 'obligation_id'> | null {
  const i = candidate.identity;
  if (!documentKey(i) || (i.olta && i.status === 'conflict')) return null;
  const request = candidate.statute ? { tool: 'get_law_text', arguments: { mst: candidate.statute.mst, ...(article ? { jo: article } : {}) } }
    : i.namespace === 'nts' ? { tool: 'get_tax_document', arguments: { ntst_dcm_id: i.document_id, include_full_text: true, detail: 'full', body_limit: 200000 } }
    : i.namespace === 'moleg' && i.family === 'precedent' ? { tool: 'get_decision_text', arguments: { domain: 'precedent', id: i.document_id, full: true } }
    : i.olta ? { tool: 'lookup_local_tax_document', arguments: { document_id: i.document_id, kind: i.olta.kind,
      ...(i.olta.relationship_num ? { relationship_num: i.olta.relationship_num } : {}) } }
    : i.namespace === 'olta' && i.document_number ? { tool: 'lookup_local_tax_document', arguments: { document_number: i.document_number } } : null;
  return request ? { ...request, issue_ids: issueIds, purpose: 'context' } : null;
}
export function nextCandidateStep(coverage: Coverage): ResearchStep | null {
  const priority = (c: Candidate) => c.identity.kind === 'supreme_court' ? 0 : c.statute ? 1 : c.discovery_role === 'subsequent' ? 3 : 2;
  for (const c of [...coverage.candidates].sort((a, b) => priority(a) - priority(b))) {
    if (c.discovery_role === 'exploratory' || c.state === 'out_of_current_scope' || c.retry_exhausted || c.retry_after_ms) continue;
    const ids = candidateRead(c, coverage.effective_evidence).missing.get(c.next_article);
    if (!ids) continue;
    const request = bodyRequest(c, ids, c.next_article);
    if (request) return { ...request, obligation_id: c.candidate_id };
  }
  return null;
}

/** One observed query may cover several issues only when their predeclared source scope is identical. */
export function nextRequiredResearchStep(coverage: Coverage): ResearchStep | null {
  const first = coverage.obligations.find(o => o.next_step && !o.retry_after_ms);
  if (!first?.next_step) return nextCandidateStep(coverage);
  const step = first.next_step;
  const same = coverage.obligations.filter(o => o.next_step && !o.retry_after_ms && o.anchor_key === first.anchor_key && o.family === first.family
    && o.purpose === first.purpose && o.channel === first.channel && o.next_step.tool === step.tool
    && o.next_step.purpose === step.purpose && digest(o.next_step.arguments) === digest(step.arguments));
  return { ...step, issue_ids: [...new Set(same.flatMap(o => o.next_step!.issue_ids))] };
}

/** One current-revision calculation shared by reasoning, applicability and scope completion. */
export function researchCoverage(plan: Plan, revision: number, evidence: ResearchEvidence[], attempts: ResearchAttempt[],
  storedLedger?: CandidateLedger, policy = coveragePolicy, coreEvidenceIds: string[] = [], now = Date.now()): Coverage {
  const current = attempts.filter(a => a.revision === revision), currentEvidence = evidence.filter(e => e.revision === revision);
  // Adoption is specific to this revision's obligations, not a mutation of historical discoveries.
  let ledger = storedLedger ? structuredClone(storedLedger) : { candidates: [], overflow: false };
  if (!storedLedger) {
    for (const a of attempts) ledger = addCandidates(ledger, a);
    // Rebuilding from receipts has no earlier plan for matching renamed issues.
    if (attempts.some(a => a.revision !== revision)) {
      ledger = carryCandidates(ledger, undefined, plan);
    }
  }
  const sameIssues = (a: ResearchAttempt, b: ResearchAttempt) => a.issue_ids.length === b.issue_ids.length && a.issue_ids.every(id => b.issue_ids.includes(id));
  const groupedStatute = (a: ResearchAttempt, b: ResearchAttempt) => a.tool === 'get_law_text' && a.requirement?.document_key.startsWith('moleg:statute:')
    && b.tool === a.tool && b.arguments_hash === a.arguments_hash && a.issue_ids.every(id => b.issue_ids.includes(id));
  const bodyReplacement = (a: ResearchAttempt, index: number) => current.find((b, i) => !b.search && b.attempt_id !== a.attempt_id && b.purpose === a.purpose
    && ['completed', 'empty'].includes(b.status)
    && ((sameIssues(a, b) && b.tool === a.tool && b.arguments_hash === a.arguments_hash
      && (b.evidence_ids ?? [b.evidence_id]).some(id => currentEvidence.some(e => e.evidence_id === id && e.body_scope === 'body_returned')))
      || (a.requirement && (sameIssues(a, b) || (i > index && groupedStatute(a, b)))
        && (b.evidence_ids ?? [b.evidence_id]).some(id => currentEvidence.some(e => e.evidence_id === id
        && e.body_scope === 'body_returned' && e.identity?.status === 'observed' && documentKey(e.identity) === a.requirement!.document_key
        && (!a.requirement!.document_number || e.identity.document_number === a.requirement!.document_number)
        && e.document_version !== 'unknown' && (!a.requirement!.document_version || e.document_version.replace(/-/g, '') === a.requirement!.document_version.replace(/-/g, ''))
        && (!a.requirement!.article || (e.statute_anchor?.mst && e.statute_anchor.articles.includes(a.requirement!.article)))
        && e.units.some(u => u.role === a.requirement!.role && u.date === a.requirement!.date && u.body_scope === 'body_returned' && u.source_access === 'available'))))));
  const effectiveEvidence = currentEvidence.filter(e => !['partial', 'unknown'].includes(e.body_scope)
    || !currentEvidence.some(n => n !== e && n.body_scope === 'body_returned' && n.identity && e.identity && documentKey(e.identity) && documentKey(n.identity) === documentKey(e.identity)
      && n.document_version !== 'unknown' && n.document_version === e.document_version && digest([...n.issue_ids].sort()) === digest([...e.issue_ids].sort())));
  const out: Coverage = { policy_version: policy, revision, candidates: ledger.candidates, candidate_overflow: ledger.overflow,
    obligations: [], incomplete_attempts: [], effective_evidence: effectiveEvidence, resolved_attempts: [], preparation_gaps: [],
    exploratory_gaps: current.filter(a => a.search_scope === 'exploratory' && (a.status === 'failed' || a.search?.status !== 'complete' || a.search?.has_more)) };
  for (const issue of plan.issues) {
    const anchors = [...new Map(currentEvidence.filter(e => e.issue_ids.includes(issue.id) && e.statute_anchor && e.body_scope === 'body_returned')
      .map(e => [digest({ name: e.statute_anchor!.name, articles: e.statute_anchor!.articles }), e.statute_anchor!])).values()];
    if (!anchors.length) out.preparation_gaps.push({ issue_id: issue.id, code: 'ANCHOR_PENDING' });
    for (const anchor of anchors) {
      const anchorKey = digest({ name: anchor.name, articles: anchor.articles }), tax = isTaxLaw(anchor.name), local = anchor.name.startsWith('지방세');
      // A legal-version subissue about the exact same observed statute/article does not
      // become an unrelated whole-article investigation just because its issue label differs.
      // Separate statutes (e.g. an independent VAT issue) never inherit this context.
      const sharedTopic = currentEvidence.some(e => e.statute_anchor && e.body_scope === 'body_returned'
        && digest({ name: e.statute_anchor.name, articles: e.statute_anchor.articles }) === anchorKey
        && plan.issues.some(other => e.issue_ids.includes(other.id) && temporaryHomes(plan, other)));
      const article = anchor.articles.join(' '), topic = temporaryHomes(plan, issue) || sharedTopic ? '일시적 2주택' : '';
      const families: SearchFamily[] = tax ? ['court', 'administrative', 'adjudication'] : ['court'];
      const recipe = (family: SearchFamily, purpose: Obligation['purpose'], target?: ResearchEvidence, channel?: string) => {
        const key = target?.identity ? documentKey(target.identity) ?? target.evidence_id : undefined;
        const number = target?.identity?.document_number;
        if (target && !number) { out.preparation_gaps.push({ issue_id: issue.id, code: 'SUBSEQUENT_IDENTITY_PENDING' }); return; }
        let tool: string, args: Record<string, unknown>, broad: Record<string, unknown>;
        if (family === 'statute') {
          tool = 'search_law'; args = { query: anchor.name, display: 50 }; broad = args;
        } else if (tax && !local && (family !== 'court' || target || channel === 'nts')) {
          tool = family === 'administrative' ? 'search_tax_interpretations' : 'search_tax_decisions';
          const query = number ? number + ' 변경' : purpose === 'counter' ? (topic ? '일시적 2주택 신규 주택 취득 선후' : '적용 제외') : topic ? '일시적 2주택 비과세 취득 선후' : '요건';
          args = { query, ...(number ? {} : { law: anchor.name, article }), type: family === 'court' ? 'court' : family === 'adjudication' ? channel ?? 'tribunal' : 'all', page: 1, limit: 20, sort: 'latest' };
          broad = { ...args, query: number ?? (purpose === 'counter' ? (topic ? '신규주택 취득' : '예외') : anchor.name), ...(number ? {} : { law: anchor.name, article }) };
        } else if (family === 'administrative' && local) {
          // Keep both search signatures tied to the ruling. document_number is an exact lookup in OLTA.
          tool = 'search_local_tax_interpretations';
          const query = number ? number + ' 변경' : `${anchor.name} ${article} ${topic || '요건'}`;
          args = { query, type: 'all', page: 1, limit: OLTA_LIST_DEFAULT_LIMIT };
          broad = { ...args, query: number ?? `${anchor.name} ${article}` };
        } else if (family === 'adjudication') {
          // This provider has no auditable page/filter adapter yet; the obligation stays explicit.
          out.preparation_gaps.push({ issue_id: issue.id, code: 'RECIPE_UNAVAILABLE_LOCAL_ADJUDICATION' }); return;
        } else {
          tool = 'search_decisions';
          args = { domain: 'precedent', query: number ? number + ' 변경' : `${anchor.name} ${article}${topic ? purpose === 'counter' ? ' 신규 주택 3주택' : ' 신규 주택' : purpose === 'counter' ? ' 적용 제외' : ''}`, page: 1, display: 20, sort: 'ddes', options: { search: 2, ...(tax ? { court: '대법원' } : {}) } };
          broad = { ...args, query: number ?? `${anchor.name} ${article} ${purpose === 'counter' ? '예외' : '요건'}` };
        }
        const obligation: Obligation = { obligation_id: 'ob-' + digest({ policy, issue: issue.id, anchorKey, family, purpose, key, channel }).slice(0, 24), issue_id: issue.id,
          family, purpose, channel, anchor_key: anchorKey, ...(key ? { document_key: key } : {}), recipe_id: 'criterion-v2', status: 'not_attempted', attempt_ids: [], candidate_ids: [], next_step: null };
        const requestPurpose = purpose === 'counter' ? 'counter' : purpose === 'amendment' ? 'timing' : 'context';
        const request = (parameters: Record<string, unknown>): ResearchStep => ({
          tool, arguments: parameters, purpose: requestPurpose, issue_ids: [issue.id], obligation_id: obligation.obligation_id,
        });
        const pages = (parameters: Record<string, unknown>, broadened: boolean): boolean => {
          const keys = new Map<string, ResearchAttempt>();
          const selectedIds: string[] = [];
          // Publish only after checking all available pages of this query. A
          // consistent prefix may be cited in a draft while the next page is due.
          const publish = () => {
            obligation.attempt_ids.push(...selectedIds);
            for (const [hitKey, attempt] of keys) {
              if (hitKey === key) continue;
              const c = ledger.candidates.find(c => c.key === hitKey);
              if (!c) continue;
              promoteCandidate(c, purpose, attempt, issue.id);
              if (!obligation.candidate_ids.includes(c.candidate_id)) obligation.candidate_ids.push(c.candidate_id);
            }
          };
          let total: number | null = null, startAt = 0, canRestart = false;
          for (let page = 1; page <= (family === 'statute' ? 1 : 2); page++) {
            const queryArgs = family === 'statute' ? parameters : { ...parameters, page }, signature = normalizedSearch(tool, queryArgs).signature;
            const matching = current.filter((a, i) => i >= startAt && a.tool === tool && a.issue_ids.includes(issue.id) && (a.search?.signature ?? a.search_signature) === signature
              && (purpose !== 'counter' || a.purpose === 'counter'));
            const last = matching.at(-1);
            if (last?.search?.status !== 'complete' || !['completed', 'empty'].includes(last.status)) {
              publish();
              obligation.status = last?.status === 'failed' ? 'failed' : last || page > 1 ? 'partial' : 'not_attempted';
              obligation.gap = last?.error_code ?? last?.search?.error_code;
              if (last?.status === 'pending') return false;
              if (obligation.gap === 'SEARCH_EMPTY_UNPROVED' && !broadened && digest(parameters) !== digest(broad)) {
                pages(broad, true);
                // A broader discovery may find usable candidates, but it must not
                // silently turn the original unproved absence into a completed search.
                obligation.status = 'partial'; obligation.gap = 'SEARCH_EMPTY_UNPROVED';
                return false;
              }
              const retry = retryState(matching, now);
              if (retry.exhausted) obligation.retry_exhausted = true;
              else {
                obligation.next_step = request(queryArgs);
                if (retry.retry_after_ms) obligation.retry_after_ms = retry.retry_after_ms;
              }
              return false;
            }
            const search = last.search;
            if (page === 1) {
              total = search.total;
              canRestart = matching.filter(a => a.status !== 'pending' && !a.capacity_reason).length < maxTransientAttempts;
            }
            // A fresh first page invalidates older continuations, even with the same signature.
            startAt = current.indexOf(last) + 1;
            const previousSize = keys.size;
            for (const hit of search.hits) keys.set(hit.key, last); // Include the original in the provider total.
            if (total === null || search.total !== total || keys.size !== previousSize + search.hits.length
              || (!search.has_more && keys.size !== total)) {
              obligation.status = 'partial'; obligation.gap = 'SEARCH_PAGE_SET_INCONSISTENT';
              if (canRestart) obligation.next_step = request(parameters);
              else obligation.retry_exhausted = true;
              return false;
            }
            selectedIds.push(last.attempt_id);
            if (!search.has_more) {
              publish();
              if (total === 0 && !broadened && digest(parameters) !== digest(broad)) return pages(broad, true);
              return true;
            }
          }
          publish();
          obligation.status = 'partial'; obligation.gap = 'PAGE_LIMIT_REACHED'; return false;
        };
        if (pages(args, false)) obligation.status = obligation.candidate_ids.length ? 'completed_with_candidates' : 'completed_no_candidate';
        out.obligations.push(obligation);
      };
      recipe('court', 'neutral'); recipe('court', 'counter');
      if (tax && !local) recipe('court', 'neutral', undefined, 'nts');
      for (const family of families.filter(f => f !== 'court')) {
        recipe(family, 'neutral', undefined, family === 'adjudication' ? 'tribunal' : undefined);
        if (family === 'adjudication' && !local) recipe(family, 'neutral', undefined, 'review');
      }
      recipe('statute', 'amendment');
      const seen = new Set<string>();
      for (const e of currentEvidence.filter(e => e.issue_ids.includes(issue.id) && e.identity && e.identity.family !== 'statute' && e.body_scope !== 'discovery_only')) {
        const key = documentKey(e.identity!) ?? e.evidence_id;
        if (seen.has(key)) continue;
        const candidate = ledger.candidates.find(c => candidateBody(c, [e]).length);
        // Follow-up discoveries are inspected, but only promoted legal grounds open another search generation.
        if (candidate && requiresCoreAdoption(candidate)
          && e.purpose !== 'support' && !coreEvidenceIds.includes(e.evidence_id)) continue;
        // An unadopted storage chunk must not hide a later adopted chunk of this
        // document. Deduplicate only after the current issue's eligibility check.
        seen.add(key);
        const kind = e.identity!.kind;
        if (kind === 'tax_appeal') {
          const type = e.identity!.observations.find(o => o.field === 'documentType')?.value ?? '';
          if (!/심판|심사/.test(type)) out.preparation_gaps.push({ issue_id: issue.id, code: 'SUBSEQUENT_ADJUDICATION_TYPE_PENDING' });
          else recipe('adjudication', 'subsequent', e, /심판/.test(type) ? 'tribunal' : 'review');
          recipe('court', 'subsequent', e);
        } else recipe(kind === 'administrative_interpretation' ? 'administrative' : 'court', 'subsequent', e);
      }
    }
  }
  // Earlier verified pages only prove a retry succeeded. They never count as
  // current search results or clear failures that happened after that success.
  const accepted = [...out.obligations, ...current.flatMap(a => a.confirmed_pages ?? [])];
  for (const [index, attempt] of current.entries()) {
    if (attempt.search_scope === 'exploratory') continue;
    if (attempt.status === 'pending') { out.incomplete_attempts.push(attempt); continue; }
    if (attempt.status !== 'failed' && (attempt.search ? attempt.search.status === 'complete' : attempt.status !== 'empty')) continue;
    const signature = attempt.search?.signature ?? attempt.search_signature;
    if (!signature) {
      const b = bodyReplacement(attempt, index);
      if (b) out.resolved_attempts.push({ attempt_id: attempt.attempt_id, resolved_by_attempt_id: b.attempt_id });
      else out.incomplete_attempts.push(attempt);
      continue;
    }
    // A grouped success may cover a single failed issue, or separate retries may
    // cover different parts of a failed group. Never narrow the stored receipt.
    const replacements = new Set<string>();
    const missing = (attempt.required_issue_ids ?? attempt.issue_ids).filter(issue => {
      const b = current.find((candidate, i) => i > index && candidate.tool === attempt.tool
        && (candidate.purpose === attempt.purpose || (attempt.obligation_purpose && candidate.obligation_purpose === attempt.obligation_purpose
          && candidate.purpose !== 'counter' && attempt.purpose !== 'counter'))
        && candidate.search?.signature === signature && candidate.search.status === 'complete'
        && accepted.some(o => o.issue_id === issue && (!attempt.obligation_purpose || o.purpose === attempt.obligation_purpose)
          && o.attempt_ids.includes(candidate.attempt_id)));
      if (b) replacements.add(b.attempt_id);
      return !b;
    });
    if (missing.length) out.incomplete_attempts.push({ ...attempt, issue_ids: missing });
    else for (const id of replacements) out.resolved_attempts.push({ attempt_id: attempt.attempt_id, resolved_by_attempt_id: id });
  }
  for (const candidate of out.candidates) {
    if (candidate.discovery_role === 'exploratory' || candidate.state === 'out_of_current_scope') continue;
    // One deleted or throttled article must not hide other readable articles.
    const { missing } = candidateRead(candidate, out.effective_evidence);
    if (!missing.size) continue;
    let delay: number | undefined, scheduled = false;
    for (const [article, ids] of missing) {
      const request = bodyRequest(candidate, ids, article);
      if (!request) break;
      const hash = digest(request.arguments);
      const retry = retryState(current.filter(a => a.tool === request.tool && a.arguments_hash === hash
        && (!candidate.statute || ids.every(id => a.issue_ids.includes(id)))), now);
      if (retry.exhausted) continue;
      if (retry.retry_after_ms) {
        delay = Math.min(delay ?? Infinity, retry.retry_after_ms);
        continue;
      }
      if (article) candidate.next_article = article;
      scheduled = true;
      break;
    }
    if (!scheduled && delay) candidate.retry_after_ms = delay;
    else if (!scheduled) candidate.retry_exhausted = true;
  }
  const delays = [...out.obligations, ...out.candidates].map(item => item.retry_after_ms ?? 0).filter(ms => ms > 0);
  if (delays.length) out.retry_after_ms = Math.min(...delays);
  return out;
}
export function candidateGaps(coverage: Coverage, analysis: IssueAnalysisInput): { code: string; detail: string }[] {
  const gaps: { code: string; detail: string }[] = [];
  if (coverage.candidate_overflow) gaps.push({ code: 'CANDIDATE_OVERFLOW', detail: '후보 원장 용량 초과; 조사 완료 아님' });
  for (const c of coverage.candidates) {
    if (c.discovery_role === 'exploratory' && !analysis.legal_basis?.authorities.some(a => candidateBody(c, coverage.effective_evidence).some(e => e.evidence_id === a.evidence_id))) continue;
    if (c.state === 'out_of_current_scope') { gaps.push({ code: 'CANDIDATE_SCOPE_CHANGED', detail: c.candidate_id }); continue; }
    if (!c.issue_ids.includes(analysis.issue_id)) continue;
    const { bodies, missing, articles } = candidateRead(c, coverage.effective_evidence, [analysis.issue_id]);
    if (missing.size) { gaps.push({ code: 'CANDIDATE_BODY_REQUIRED', detail: c.candidate_id }); continue; }
    if (c.statute) {
      const covers = (citations: { evidence_id: string; passage_id: string }[]) => [...articles].every(article =>
        citations.some(ref => bodies.some(e => e.evidence_id === ref.evidence_id
          && e.passages.some(p => p.passage_id === ref.passage_id && p.article === article))));
      if (!analysis.legal_basis || !covers(analysis.legal_basis.statutes.map(s => s.citation))
        || !covers(analysis.legal_basis.temporal_application.citations))
        gaps.push({ code: 'AMENDMENT_VERSION_REVIEW_REQUIRED', detail: c.candidate_id });
      continue;
    }
    const review = analysis.legal_basis?.authorities.find(a => bodies.some(e => e.evidence_id === a.evidence_id));
    if (!review || review.disposition === 'unresolved') gaps.push({ code: 'CANDIDATE_REVIEW_REQUIRED', detail: c.candidate_id });
  }
  return gaps;
}
