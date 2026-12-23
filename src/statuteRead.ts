import type { Candidate } from './researchCandidates.js';
import type { ResearchAttempt, ResearchEvidence } from './researchEvidence.js';
import { documentDateIso } from './providerText.js';
import { requestedSection, type Section } from './molegText.js';

type Requirement = NonNullable<ResearchAttempt['requirement']>;
type Statute = NonNullable<Candidate['statute']>;

/** A search hit identifies an enactment. The reader can additionally select a
 * different point in time, a particular article, all main text, or the annex. */
export type StatuteTarget = Section & { name: string; as_of?: string; law_id?: string };

/** Persist the target before I/O so a timeout and a returned body have exactly
 * the same matching rule. efYd is an as-of day, not necessarily the effective day. */
export function candidateRequirement(candidate: Candidate, args: Record<string, unknown>): Requirement {
  const { statute, identity } = candidate;
  const source = { role: 'document', date: null, document_number: identity.document_number };
  if (!statute) return { ...source, document_key: candidate.key, document_version: identity.date,
    issuer: { kind: identity.kind, agency: identity.agency } };
  const day = args.efYd === undefined ? undefined : documentDateIso(args.efYd);
  const section = day === null ? { section: 'invalid' as const } : requestedSection(args);
  return { ...source, document_key: 'moleg:statute:' + statute.mst,
    document_version: statute.effective_date,
    statute: { name: statute.name, ...(day ? { as_of: day, law_id: statute.law_id } : {}), ...section } };
}

function observedEnactment(e: ResearchEvidence, key: string, name: string, version: string | null) {
  const lookup = e.statute_anchor ?? e.statute_lookup;
  return e.tool === 'get_law_text' && e.identity?.status === 'observed'
    && !!lookup?.mst && lookup.mst === e.document_id && 'moleg:statute:' + lookup.mst === key
    && lookup.name === name && e.document_version !== 'unknown' && (!version || e.document_version === version);
}

/** Compare the enactment actually returned (including resolved history). Law IDs
 * are not MSTs. One MST may explicitly list several separate effective dates. */
export function conflictsWithStatute(candidates: Candidate[], e: ResearchEvidence) {
  const lookup = e.statute_anchor ?? e.statute_lookup;
  const mst = lookup?.mst;
  if (!mst) return false;
  const listed = candidates.filter(c => c.statute?.mst === mst && c.discovery_role !== 'exploratory' && c.state !== 'out_of_current_scope');
  if (!listed.length) return false;
  const asOf = e.identity?.statute_as_of;
  if (!asOf) return !listed.some(c => c.identity.status !== 'conflict' && matchesStatuteVersion(e, c.statute!));

  // A day before every listed enactment may legitimately resolve to an
  // earlier version. Once a listed day applies, the read cannot precede it.
  const versions = listed.filter(c => c.identity.status !== 'conflict');
  const day = documentDateIso(e.document_version);
  if (!versions.length || !day || day > asOf) return true;
  if (listed.some(c => {
    const date = documentDateIso(c.statute!.effective_date);
    return c.identity.status === 'conflict' && (!date || date <= asOf);
  })) return true;
  const active = versions.filter(c => {
    const date = documentDateIso(c.statute!.effective_date);
    return date && date <= asOf;
  });
  if (!active.length) return !versions.some(c => c.statute!.name === lookup.name);
  return active.some(c => documentDateIso(c.statute!.effective_date)! > day)
    || !active.some(c => matchesStatuteVersion(e, c.statute!));
}

function matchesStatuteVersion(e: ResearchEvidence, statute: Statute) {
  return observedEnactment(e, 'moleg:statute:' + statute.mst, statute.name, statute.effective_date);
}

/** Only an article-bearing read can satisfy the amendment research obligation. */
export function matchesStatuteCandidate(e: ResearchEvidence, statute: Statute) {
  return !!e.statute_anchor && matchesStatuteVersion(e, statute);
}

/** Validate the requested lookup independently of amendment coverage. A verified
 * redirect answers an as-of request, but cannot change the candidate's MST. */
export function matchesStatuteRead(e: ResearchEvidence, request: Requirement, sameRequest: boolean) {
  const target = request.statute;
  if (!target || target.section === 'invalid' || (!sameRequest && (target.section !== 'article' || target.as_of))) return false;
  const redirect = e.identity?.statute_resolution;
  if (redirect) {
    if (!sameRequest || redirect.as_of !== target.as_of || redirect.prior_law) return false;
    if (redirect.requested_mst && 'moleg:statute:' + redirect.requested_mst !== request.document_key) return false;
    if (redirect.requested_law_id && redirect.requested_law_id !== target.law_id) return false;
    if (!redirect.requested_mst && !redirect.requested_law_id) return false;
  }
  const key = redirect ? 'moleg:statute:' + redirect.mst : request.document_key;
  if (!observedEnactment(e, key, target.name, target.as_of ? null : request.document_version)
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
