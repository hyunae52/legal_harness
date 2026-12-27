import { taxContextField } from './taxDocumentBody.js';
import type { EvidenceUnit, Passage, ResearchAttempt, ResearchEvidence } from './researchEvidence.js';
import type { Candidate } from './researchCandidates.js';
import { compatibleIssuer, documentDateIso, documentKey, matchesNativeDocumentNumber, type Issuer } from './researchIdentity.js';
import { candidateRequirement, conflictsWithStatute, matchesStatuteRead } from './statuteRead.js';

type Receipt = Pick<ResearchEvidence, 'body_scope' | 'units'>;
const returned = (unit: EvidenceUnit) => unit.source_access === 'available' && unit.body_scope === 'body_returned';

/** Receipt completeness is independent from who made a particular statement.
 * Derive context from the original field for both new and saved receipts. */
export function isContextPassage(p: Passage, quote?: string) {
  if (p.field?.startsWith('document.') && taxContextField(p.field.slice('document.'.length))) return true;
  if (!p.context_ranges?.length) return false;
  let offset = 0;
  for (const [start, end] of p.context_ranges) {
    if (end <= p.start || start >= p.end) continue;
    const left = Math.max(0, start - p.start), right = Math.min(p.text.length, end - p.start);
    if (quote) {
      // A citation has no occurrence selector. Reject an ambiguous quotation
      // even if a second copy also occurs in the answer.
      const found = p.text.indexOf(quote, Math.max(0, left - quote.length + 1));
      if (found >= 0 && found < right) return true;
    } else {
      if (p.text.slice(offset, left).trim()) return false;
      offset = right;
    }
  }
  return !quote && !p.text.slice(offset).trim();
}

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
    if (!article) return hasVersionedBody(e) && e.statute_lookup?.addenda === lookup.addenda && !e.statute_lookup.mst
      && e.statute_lookup.name === lookup.name && !refresh.passages.some(p => p.article);
    return !lookup.addenda && hasStatuteAnchor(e) && !e.statute_anchor.mst && e.statute_anchor.name === lookup.name
      && e.statute_anchor.law_id === refresh.document_id && e.statute_anchor.articles.includes(article);
  });
}

/** A provider refresh is corroboration. Apply the same prerequisite wherever
 * a passage is used, including a necessity decision made before final review. */
export function isInvestigated(evidence: ResearchEvidence[], issue: string, source: ResearchEvidence, article?: string) {
  return source.tool !== 'check_legal_sources' || coversRefresh(evidence, issue, source, article);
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

function sameVersion(a: string, b: string) {
  if (a === 'unknown' || b === 'unknown') return false;
  if (a === b) return true;
  const date = documentDateIso(a);
  return date !== null && date === documentDateIso(b);
}

/** OLTA can establish which document was read without establishing the court's tier. */
export function matchesCandidateDocument(e: ResearchEvidence, key: string, number: string | null, version: string | null, issuer?: Issuer) {
  const identity = e.identity;
  return !!identity && (identity.status === 'observed' || (identity.status === 'unknown' && !!identity.olta))
    && documentKey(identity) === key && matchesNativeDocumentNumber(number, identity)
    && (!issuer || compatibleIssuer(issuer, identity)) && (!version || sameVersion(e.document_version, version));
}

/** A historical receipt remains inspectable even if it cannot serve as current evidence. */
export function conflictsWithCandidate(candidates: Candidate[], e: ResearchEvidence) {
  if (!e.identity) return false;
  if (e.identity.family === 'statute') return conflictsWithStatute(candidates, e);
  const key = documentKey(e.identity);
  const listed = candidates.find(c => c.key === key && c.discovery_role !== 'exploratory' && c.state !== 'out_of_current_scope');
  return !!listed && (listed.identity.status === 'conflict' || !matchesCandidateDocument(e, listed.key,
    listed.identity.document_number, listed.identity.date, listed.identity));
}

/** An incomplete statute may have no parseable heading. Its original request retains the
 * article, addendum, MST/lawId namespace and any historical dates even in that case. */
function supersedes(full: ResearchEvidence, partial: ResearchEvidence) {
  if (full.revision !== partial.revision || (partial.purpose === 'counter' && full.purpose !== 'counter')) return false;
  if (!full.identity || !partial.identity || full.identity.status === 'conflict' || partial.identity.status === 'conflict') return false;
  if (!compatibleIssuer(partial.identity, full.identity)) return false;
  const key = documentKey(partial.identity);
  if (!key || key !== documentKey(full.identity) || !matchesNativeDocumentNumber(partial.identity.document_number, full.identity)) return false;
  if (partial.identity.family === 'statute' && (full.tool !== partial.tool || full.arguments_hash !== partial.arguments_hash)) return false;
  // Only a complete native OLTA response gets a snapshot. A missing date is
  // never a wildcard for a different dated version or for another provider.
  const snapshot = partial.identity.olta && !partial.identity.date && !full.identity.date
    && partial.document_version === 'unknown' && full.document_version === 'olta:snapshot:' + full.response_hash;
  const matches = (a: string, b: string) => sameVersion(a, b) || (snapshot && a === full.document_version && b === 'unknown');
  if (!matches(full.document_version, partial.document_version)) return false;
  return partial.units.length > 0 && partial.units.every(p => full.units.some(u =>
    u.role === p.role && u.date === p.date && u.document_id === p.document_id && matches(u.document_version, p.document_version)));
}

/** Retire gaps per issue without changing the receipts kept for quote verification. */
export function effectiveEvidence(evidence: ResearchEvidence[]) {
  return evidence.flatMap((e, index) => {
    if (!['partial', 'unknown'].includes(e.body_scope)) return [e];
    const missing = new Set(e.issue_ids);
    for (let i = index + 1; i < evidence.length && missing.size; i++) {
      const full = evidence[i];
      if (hasCompleteBody(full) && supersedes(full, e)) for (const issue of full.issue_ids) missing.delete(issue);
    }
    if (missing.size === e.issue_ids.length) return [e];
    return missing.size ? [{ ...e, issue_ids: [...missing] }] : [];
  });
}

/** A date change requires an accepted listing between the partial receipt and
 * the new body. Use the same issue-specific confirmation point as failed reads. */
export function retireCorrectedPartials(evidence: ResearchEvidence[], attempts: ResearchAttempt[], candidates: Candidate[],
  correctionIndex: (candidate: Candidate, issue: string, index: number) => number) {
  return evidence.flatMap(e => {
    if (e.body_scope !== 'partial') return [e];
    const old = e.identity, day = documentDateIso(e.document_version);
    if (!old || old.status !== 'observed' || old.family === 'statute'
      || !old.document_number || !old.agency || !day || day !== documentDateIso(old.date)
      || e.units.length !== 1 || e.units[0].role !== 'document' || e.units[0].date !== null) return [e];
    const key = documentKey(old);
    const c = candidates.find(c => c.key === key && c.discovery_role !== 'exploratory' && c.state !== 'out_of_current_scope');
    if (!c || c.identity.document_number !== old.document_number || !compatibleIssuer(old, c.identity)
      || day === documentDateIso(c.identity.date)) return [e];
    const index = attempts.findIndex(a => a.evidence_ids?.includes(e.evidence_id) || a.evidence_id === e.evidence_id);
    if (index < 0) return [e];
    const request = { ...attempts[index], requirement: candidateRequirement(c, {}) };
    // A listing may omit the agency, so also compare the two receipts directly.
    const sameIssuer = evidence.filter(full => full.identity?.agency && compatibleIssuer(old, full.identity));
    const missing = e.issue_ids.filter(issue => {
      const confirmed = correctionIndex(c, issue, index);
      return confirmed <= index || !bodyReplacement(attempts, sameIssuer, request, confirmed, [issue], 'counter_only');
    });
    if (missing.length === e.issue_ids.length) return [e];
    return missing.length ? [{ ...e, issue_ids: missing }] : [];
  });
}

function satisfies(e: ResearchEvidence, request: NonNullable<ResearchAttempt['requirement']>, sameRequest: boolean) {
  if (request.document_key.startsWith('moleg:statute:')) return matchesStatuteRead(e, request, sameRequest);
  return matchesCandidateDocument(e, request.document_key, request.document_number, request.document_version, request.issuer)
    && e.document_version !== 'unknown'
    && e.units.some(u => u.role === request.role && u.date === request.date);
}

/** For a failed call with no body, accept a matching retry or the exact observed candidate it required.
 * Regrouped retries across issues require identical request arguments or a non-statute candidate requirement. */
export function bodyReplacement(attempts: ResearchAttempt[], evidence: ResearchEvidence[], failed: ResearchAttempt,
  index: number, issues = failed.issue_ids, purposeMatch: 'exact' | 'counter_only' = 'exact') {
  const covers = (ids: string[]) => issues.every(issue => ids.includes(issue));
  return attempts.find((retry, i) => {
    if (i <= index || retry.search || retry.attempt_id === failed.attempt_id
      || ((purposeMatch === 'exact' || failed.purpose === 'counter') && retry.purpose !== failed.purpose)
      || !['completed', 'empty'].includes(retry.status)) return false;
    const sameRequest = retry.tool === failed.tool && retry.arguments_hash === failed.arguments_hash;
    const sameScope = sameIssues(failed.issue_ids, retry.issue_ids);
    const grouped = covers(retry.issue_ids) && (sameRequest
      || (!!failed.requirement && !failed.requirement.document_key.startsWith('moleg:statute:')));
    if (!sameScope && !grouped) return false;
    const ids = retry.evidence_ids ?? [retry.evidence_id];
    return evidence.some(e => ids.includes(e.evidence_id) && covers(e.issue_ids) && hasCompleteBody(e)
      && (failed.requirement ? satisfies(e, failed.requirement, sameRequest) : sameRequest));
  });
}
