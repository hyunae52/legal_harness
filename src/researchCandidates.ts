import { digest } from './contracts.js';
import { maxPlanIssues, type Plan } from './researchContracts.js';
import type { ResearchAttempt } from './researchEvidence.js';
import { compatibleIssuer, documentDateIso, type SourceIdentity } from './researchIdentity.js';
import type { SearchHit } from './researchSearch.js';
import type { Obligation } from './researchCoverage.js';
import { normalizeQuery } from './researchSearchScope.js';

export interface Candidate {
  candidate_id: string; key: string; identity: SourceIdentity; title: string; related_laws: string;
  discovered_in: string[]; issue_ids: string[]; first_revision: number; last_revision: number;
  /** Receipt ID → accepted positions in its issue_ids. Raw discoveries are retained separately. */
  accepted_in?: Record<string, number[]>;
  /** First accepted observation of the current version. Earlier reads do not spend its retry budget. */
  identity_since?: string;
  unmapped_issue_ids?: string[];
  state: 'triage_pending' | 'reassessment_required' | 'out_of_current_scope';
  discovery_role?: 'primary' | 'subsequent' | 'exploratory'; statute?: SearchHit['statute'];
  next_article?: string;
  retry_exhausted?: boolean; retry_after_ms?: number;
}
export interface CandidateLedger { candidates: Candidate[]; overflow: boolean }
export function matchesStatuteName(statute: NonNullable<SearchHit['statute']>, name: string) {
  return [statute.name, ...(statute.linked_names ?? [])].some(n => normalizeQuery(n) === normalizeQuery(name));
}

/** An amendment search returns both exact-name enactments and partial matches (e.g. 시행령/시행규칙).
 * Promote only exact-name enactments and same-lawId enactments (such as upcoming renames). */
export function matchesAmendmentHit(attempt: ResearchAttempt, hit: SearchHit, targetName = attempt.search?.query.trim()): boolean {
  if (!hit.statute || !targetName) return true;
  if (matchesStatuteName(hit.statute, targetName)) return true;
  return !!hit.statute.law_id && (attempt.search?.hits ?? []).some(
    other => other.statute && other.statute.law_id === hit.statute!.law_id && matchesStatuteName(other.statute, targetName));
}

/** These discoveries open their own follow-up only when adopted as current grounds. */
export const requiresCoreAdoption = (candidate: Candidate) => candidate.discovery_role === 'subsequent' || candidate.discovery_role === 'exploratory';
export function promoteCandidate(candidate: Candidate, purpose: Obligation['purpose'], attempt: ResearchAttempt, issueId: string,
  confirmed = true, confirmedAt = attempt.attempt_id) {
  const position = attempt.issue_ids.indexOf(issueId);
  const hit = attempt.search?.hits.find(h => h.key === candidate.key);
  const index = candidate.discovered_in.indexOf(attempt.attempt_id);
  if (position < 0 || !hit || index < 0) return;
  if (candidate.discovery_role === 'exploratory') {
    // An earlier exploratory or rejected page cannot donate its issues or identity.
    candidate.issue_ids = [];
    delete candidate.unmapped_issue_ids;
    candidate.identity = structuredClone(hit.identity);
    if (!hit.statute && confirmed) candidate.identity_since = confirmedAt;
    candidate.title = hit.title; candidate.related_laws = hit.related_laws;
    if (hit.statute) candidate.statute = hit.statute;
    candidate.discovery_role = 'subsequent';
  } else if (confirmed) reconcileIdentity(candidate, hit, index, confirmedAt);
  if (purpose !== 'subsequent') candidate.discovery_role = 'primary';
  candidate.accepted_in ??= {};
  const positions = candidate.accepted_in[attempt.attempt_id] ??= [];
  if (!positions.includes(position)) positions.push(position);
  bindIssues(candidate, [issueId]);
}

function reconcileIdentity(candidate: Candidate, hit: SearchHit, index: number, confirmedAt = candidate.discovered_in[index]) {
  const previous = candidate.identity, next = hit.identity;
  if (previous.status === 'conflict') return;
  if (!compatibleIssuer(previous, next) || previous.document_number !== next.document_number || next.status === 'conflict') {
    previous.status = 'conflict';
    return;
  }
  if (candidate.statute) {
    const prevEff = candidate.statute.effective_date, nextEff = hit.statute?.effective_date ?? null;
    if (!hit.statute || candidate.statute.name !== hit.statute.name || (prevEff && nextEff && prevEff !== nextEff)) {
      previous.status = 'conflict';
    } else {
      if (!prevEff && nextEff && !candidate.discovered_in.slice(index + 1).some(other => candidate.accepted_in?.[other]))
        candidate.statute = { ...candidate.statute, effective_date: nextEff };
      if (hit.statute.linked_names?.length) candidate.statute = { ...candidate.statute,
        linked_names: [...new Set([...(candidate.statute.linked_names ?? []), ...hit.statute.linked_names])] };
    }
    return;
  }
  // The coverage walk replays recipes, not chronological observations. A
  // correction can move the day backwards, but replay cannot rewind it.
  const later = candidate.discovered_in.slice(index + 1).some(other => candidate.accepted_in?.[other]);
  const nextIso = documentDateIso(next.date);
  const newDay = !later && nextIso !== null && documentDateIso(previous.date) !== nextIso;
  const stronger = (!previous.agency && next.agency) || (previous.kind === 'unknown' && next.kind !== 'unknown');
  if (!newDay && !stronger) return;
  candidate.identity = { ...previous, ...(newDay ? { date: next.date } : {}),
    agency: previous.agency ?? next.agency, kind: previous.kind === 'unknown' ? next.kind : previous.kind,
    status: next.status === 'observed' ? next.status : previous.status,
    observations: [...next.observations, ...previous.observations.filter(o => !next.observations.some(n => n.field === o.field))] };
  if (newDay) candidate.identity_since = confirmedAt;
  if (!later) {
    candidate.title = hit.title; candidate.related_laws = hit.related_laws;
  }
}
function bindIssues(candidate: Candidate, ids: string[]) {
  if (candidate.state === 'out_of_current_scope') candidate.state = 'reassessment_required';
  candidate.issue_ids = [...new Set([...candidate.issue_ids, ...ids])];
  if (candidate.unmapped_issue_ids) {
    candidate.unmapped_issue_ids = candidate.unmapped_issue_ids.filter(id => !candidate.issue_ids.includes(id));
    if (!candidate.unmapped_issue_ids.length) delete candidate.unmapped_issue_ids;
  }
}

/** A single complete primary page establishes its required issues immediately.
 * All other adoptions need a verified page sequence. */
export function singlePageIssues(attempt: ResearchAttempt) {
  const { search } = attempt;
  return attempt.search_scope !== 'exploratory' && attempt.obligation_purpose !== 'subsequent'
    && search?.status === 'complete' && search.page === 1 && !search.has_more
    ? attempt.required_issue_ids ?? attempt.issue_ids : undefined;
}

export function addCandidates(ledger: CandidateLedger, attempt: ResearchAttempt, max = 128): CandidateLedger {
  const next = structuredClone(ledger);
  const confirmed = singlePageIssues(attempt);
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
    if (confirmed && (attempt.obligation_purpose !== 'amendment' || matchesAmendmentHit(attempt, hit))) {
      for (const id of confirmed) promoteCandidate(current, attempt.obligation_purpose ?? 'neutral', attempt, id);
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

type ConfirmedPages = NonNullable<ResearchAttempt['confirmed_pages']>[number];

/** Replay exactly the validated pages. The original document counts towards the
 * source's total but isn't a new discovery in its own follow-up search. */
function acceptPages(ledger: CandidateLedger, pages: ConfirmedPages, byId: Map<string, ResearchAttempt>) {
  let changed = false;
  const confirmedAt = pages.attempt_ids.at(-1);
  for (const id of pages.attempt_ids) {
    const attempt = byId.get(id);
    if (attempt?.search?.status !== 'complete') continue;
    const position = attempt.issue_ids.indexOf(pages.issue_id);
    if (position < 0) continue;
    for (const hit of attempt.search.hits) {
      if (hit.key === pages.document_key) continue;
      if (pages.purpose === 'amendment' && !matchesAmendmentHit(attempt, hit)) continue;
      const candidate = ledger.candidates.find(c => c.key === hit.key);
      if (!candidate || (candidate.accepted_in?.[id]?.includes(position)
        && (pages.purpose === 'subsequent' || candidate.discovery_role === 'primary'))) continue;
      promoteCandidate(candidate, pages.purpose, attempt, pages.issue_id, true, confirmedAt ?? attempt.attempt_id);
      changed = true;
    }
  }
  return changed;
}

/** After a search or a new anchor, persist only fully validated adoptions.
 * Replacing a page later must not erase an earlier obligation to read a body.
 * Copy on commit to leave the previous session intact if storage admission fails. */
export function confirmSearches(ledger: CandidateLedger, attempts: ResearchAttempt[], complete: Obligation[], observed?: ResearchAttempt) {
  const next = structuredClone(ledger);
  const byId = new Map(attempts.map(a => [a.attempt_id, a]));
  const retry = observed?.search?.status === 'complete' && !observed.search.has_more
    && attempts.some(a => a.revision === observed.revision && a.tool === observed.tool && a.search_scope === 'required'
      && (a.status === 'failed' || a.search?.status === 'partial'));
  for (const obligation of complete) {
    const last = byId.get(obligation.attempt_ids.at(-1)!);
    if (!last) continue;
    const pages: ConfirmedPages = { issue_id: obligation.issue_id, purpose: obligation.purpose,
      ...(obligation.document_key ? { document_key: obligation.document_key } : {}), attempt_ids: obligation.attempt_ids };
    const adopted = acceptPages(next, pages, byId);
    // A complete empty retry still matters if a later first page shrinks the result set.
    if (!adopted && !(retry && obligation.attempt_ids.includes(observed.attempt_id))) continue;
    if (last.confirmed_pages?.some(p => p.issue_id === pages.issue_id && p.purpose === pages.purpose
      && p.document_key === pages.document_key && digest(p.attempt_ids) === digest(pages.attempt_ids))) continue;
    byId.set(last.attempt_id, { ...last, confirmed_pages: [...(last.confirmed_pages ?? []), pages] });
  }
  return { ledger: next, attempts: [...byId.values()] };
}

export function rebuildCandidates(attempts: ResearchAttempt[], revision?: number,
  carry?: (ledger: CandidateLedger) => CandidateLedger): CandidateLedger {
  const byId = new Map(attempts.map(a => [a.attempt_id, a]));
  let ledger: CandidateLedger = { candidates: [], overflow: false };
  let hadEarlier = false, carried = false;
  for (const attempt of attempts) {
    if (revision !== undefined && attempt.revision < revision) hadEarlier = true;
    if (carry && revision !== undefined && !carried && hadEarlier && attempt.revision >= revision) {
      ledger = carry(ledger); carried = true;
    }
    if (!attempt.search) continue;
    ledger = addCandidates(ledger, attempt);
    for (const pages of attempt.confirmed_pages ?? []) acceptPages(ledger, pages, byId);
  }
  if (carry && hadEarlier && !carried) ledger = carry(ledger);
  return ledger;
}
