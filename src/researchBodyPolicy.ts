import type { EvidenceUnit, ResearchAttempt, ResearchEvidence } from './researchEvidence.js';
import { documentKey } from './researchIdentity.js';

type Receipt = Pick<ResearchEvidence, 'body_scope' | 'units'>;
const returned = (unit: EvidenceUnit) => unit.source_access === 'available' && unit.body_scope === 'body_returned';

/** A response can contain a readable current article and a missing historical unit. */
export function hasCompleteBody(e: Receipt) {
  return e.body_scope === 'body_returned' && e.units.length > 0 && e.units.every(returned);
}

/** An unclassified authority can still have a readable body, e.g. OLTA court records. */
export function hasObservedBody(e: ResearchEvidence) {
  return hasCompleteBody(e) && e.identity?.status === 'observed';
}

export function hasVersionedBody(e: ResearchEvidence) {
  return hasObservedBody(e) && e.document_version !== 'unknown';
}

export function hasStatuteAnchor(e: ResearchEvidence): e is ResearchEvidence & { statute_anchor: NonNullable<ResearchEvidence['statute_anchor']> } {
  return e.tool === 'get_law_text' && !!e.statute_anchor && hasVersionedBody(e);
}

/** Refreshes can confirm a previously investigated article, never stand in for the initial read.
 * lawId and MST identify different things even when their digits are identical. */
export function coversRefresh(evidence: ResearchEvidence[], issue: string, refresh: ResearchEvidence, article: string | undefined) {
  const lookup = refresh.statute_lookup;
  if (!lookup || refresh.document_id === 'unknown' || !hasVersionedBody(refresh)) return false;
  return evidence.some(e => {
    if (e.tool !== 'get_law_text' || e.revision !== refresh.revision || !e.issue_ids.includes(issue)
      || e.document_id !== refresh.document_id || e.document_version !== refresh.document_version) return false;
    if (lookup.addenda) return hasVersionedBody(e) && e.statute_lookup?.addenda && e.statute_lookup.name === lookup.name;
    return !!article && hasStatuteAnchor(e) && !e.statute_anchor.mst && e.statute_anchor.name === lookup.name
      && e.statute_anchor.law_id === refresh.document_id && e.statute_anchor.articles.includes(article);
  });
}

/** Count a missing source role once per response, including responses split into storage chunks. */
export function incompleteSourceUnits(evidence: ResearchEvidence[], issue?: string) {
  const seen = new Set<string>();
  return evidence.flatMap(e => {
    const key = e.manifest_id ?? e.evidence_id;
    if (seen.has(key) || (issue && !e.issue_ids.includes(issue))) return [];
    seen.add(key);
    return e.units.filter(u => u.source_access === 'unavailable' || u.body_scope === 'partial' || u.body_scope === 'unknown')
      .map(unit => ({ evidence_id: e.evidence_id, unit, code: unit.source_access === 'unavailable'
        ? 'UNAVAILABLE_SOURCE_ROLE' : 'SOURCE_ROLE_BODY_INCOMPLETE' }));
  });
}

const sameIssues = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id));

/** An incomplete statute may have no parseable heading. Its original request retains the
 * article, addendum, MST/lawId namespace and any historical dates even in that case. */
function supersedes(full: ResearchEvidence, partial: ResearchEvidence) {
  if (!full.identity || !partial.identity || full.identity.status === 'conflict' || partial.identity.status === 'conflict') return false;
  const key = documentKey(partial.identity);
  if (!key || key !== documentKey(full.identity) || full.document_version === 'unknown' || full.document_version !== partial.document_version
    || !sameIssues(full.issue_ids, partial.issue_ids)) return false;
  if (partial.identity.family === 'statute' && (full.tool !== partial.tool || full.arguments_hash !== partial.arguments_hash)) return false;
  return partial.units.length > 0 && partial.units.every(p => full.units.some(u =>
    u.role === p.role && u.date === p.date && u.document_id === p.document_id && u.document_version === p.document_version));
}

/** Keep the original receipts for quote verification. Only the outstanding gaps can be retired. */
export function effectiveEvidence(evidence: ResearchEvidence[]) {
  const full = evidence.filter(hasCompleteBody);
  return evidence.filter(e => !['partial', 'unknown'].includes(e.body_scope) || !full.some(n => supersedes(n, e)));
}

function satisfies(e: ResearchEvidence, request: NonNullable<ResearchAttempt['requirement']>) {
  return e.identity?.status === 'observed' && documentKey(e.identity) === request.document_key
    && (!request.document_number || e.identity.document_number === request.document_number)
    && e.document_version !== 'unknown' && (!request.document_version || e.document_version.replace(/-/g, '') === request.document_version.replace(/-/g, ''))
    && (!request.article || (e.statute_anchor?.mst && e.statute_anchor.articles.includes(request.article)))
    && e.units.some(u => u.role === request.role && u.date === request.date);
}

/** For a failed call with no body, accept a matching retry or the exact observed candidate it required. */
export function bodyReplacement(attempts: ResearchAttempt[], evidence: ResearchEvidence[], failed: ResearchAttempt, index: number) {
  return attempts.find((retry, i) => {
    if (retry.search || retry.attempt_id === failed.attempt_id || retry.purpose !== failed.purpose
      || !['completed', 'empty'].includes(retry.status)) return false;
    const sameRequest = retry.tool === failed.tool && retry.arguments_hash === failed.arguments_hash;
    const sameScope = sameIssues(failed.issue_ids, retry.issue_ids);
    const grouped = i > index && sameRequest && failed.tool === 'get_law_text'
      && failed.requirement?.document_key.startsWith('moleg:statute:') && failed.issue_ids.every(id => retry.issue_ids.includes(id));
    if (!sameScope && !grouped) return false;
    const ids = retry.evidence_ids ?? [retry.evidence_id];
    return evidence.some(e => ids.includes(e.evidence_id) && hasCompleteBody(e)
      && (failed.requirement ? satisfies(e, failed.requirement) : sameRequest));
  });
}
