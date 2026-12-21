import type { Candidate } from './researchCandidates.js';
import type { ResearchAttempt, ResearchEvidence } from './researchEvidence.js';
import { documentDateIso } from './providerText.js';
import { requestedSection, type Section } from './molegText.js';

type Requirement = NonNullable<ResearchAttempt['requirement']>;
type Statute = NonNullable<Candidate['statute']>;

/** A search hit identifies an enactment. The reader can additionally select a
 * different point in time, a particular article, all main text, or the annex. */
export type StatuteTarget = Section & { name: string; as_of?: string };

/** Persist the target before I/O so a timeout and a returned body have exactly
 * the same matching rule. efYd is an as-of day, not necessarily the effective day. */
export function candidateRequirement(candidate: Candidate, args: Record<string, unknown>): Requirement {
  const { statute, identity } = candidate;
  const source = { role: 'document', date: null, document_number: identity.document_number };
  if (!statute) return { ...source, document_key: candidate.key, document_version: identity.date };
  const day = args.efYd === undefined ? undefined : documentDateIso(args.efYd);
  const section = day === null ? { section: 'invalid' as const } : requestedSection(args);
  return { ...source, document_key: 'moleg:statute:' + statute.mst,
    document_version: statute.effective_date,
    statute: { name: statute.name, ...(day ? { as_of: day } : {}), ...section } };
}

function observedEnactment(e: ResearchEvidence, key: string, name: string, version: string | null) {
  const lookup = e.statute_anchor ?? e.statute_lookup;
  return e.tool === 'get_law_text' && e.identity?.status === 'observed'
    && !!lookup?.mst && lookup.mst === e.document_id && 'moleg:statute:' + lookup.mst === key
    && lookup.name === name && e.document_version !== 'unknown' && (!version || e.document_version === version);
}

/** Only an article-bearing read can satisfy the amendment research obligation. */
export function matchesStatuteCandidate(e: ResearchEvidence, statute: Statute) {
  return !!e.statute_anchor && observedEnactment(e, 'moleg:statute:' + statute.mst, statute.name, statute.effective_date);
}

/** Called for both initial acceptance and recovery, after checking body completeness.
 * Only an unqualified article admits a different request (e.g. lawId corrected to MST). */
export function matchesStatuteRead(e: ResearchEvidence, request: Requirement, sameRequest: boolean) {
  const target = request.statute;
  if (!target || target.section === 'invalid' || (!sameRequest && (target.section !== 'article' || target.as_of))) return false;
  if (!observedEnactment(e, request.document_key, target.name, target.as_of ? null : request.document_version)
    || !e.units.some(u => u.role === request.role && u.date === request.date)) return false;
  if (target.as_of) {
    // An observed enactment already effective on the requested day is a
    // lower bound. A request predating it can legitimately return older text.
    const effective = documentDateIso(e.document_version), known = documentDateIso(request.document_version);
    if (!effective || effective > target.as_of || (known && known <= target.as_of && effective < known)) return false;
  }
  switch (target.section) {
    case 'article': return !!e.statute_anchor?.articles.includes(target.article);
    case 'addenda': return e.statute_lookup?.addenda === true;
    case 'full': return !!e.statute_anchor || e.statute_lookup?.addenda === false;
  }
}
