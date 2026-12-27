import { randomUUID } from 'node:crypto';
import { digest, ServiceError } from './contracts.js';
import type { Plan, RequirementAssessmentInput } from './researchContracts.js';
import type { ResearchEvidence } from './researchEvidence.js';
import { isContextPassage, hasObservedBody, hasVersionedBody, isInvestigated } from './researchBodyPolicy.js';
import { applyResearchProfiles, confirmedNoDisposal, disposalHistory, hasNoRecordedDisposalDate, otherHomesDisposalDate, separateDisposalDate, type ProfileAddition } from './researchProfiles.js';

export interface Requirement {
  requirement_id: string; revision: number; issue_id: string; issue_question: string;
  target: { kind: 'fact' | 'date'; id: string }; description: string;
  scope_status: 'current' | 'unmapped' | 'withdrawn'; status: 'unresolved' | 'required' | 'not_required_for_question';
  profile_key?: string; reason: string; assessment_issue_id?: string;
  profile_addition?: ProfileAddition;
  /** Set on a bound, provided date in conflict. Kept on withdrawal, rebuilt on re-registration. */
  had_disposal_conflict?: true;
  basis?: { kind: 'profile'; profile_key: string } | { kind: 'source'; evidence_id: string; passage_id: string;
    version: string; quote_hash: string; start: number; end: number };
}
export interface RequirementHistory { revision: number; state_version: number; event: 'plan_revision' | 'assessment';
  before_hash: string; after_hash: string; requirement_ids: string[]; reason: string;
  changes: { requirement_id: string; before: Requirement | null; after: Requirement }[] }
const normal = (value: string) => value.replace(/\s+/g, ' ').trim();
function registeredProfile(issue: Plan['issues'][number], kind: 'fact' | 'date', id: string) {
  if (issue.profile !== 'temporary_two_homes') return undefined;
  const items = kind === 'fact' ? ['housing_timeline', 'homes_before_new_acquisition', 'housing_special_exceptions']
    : ['old_home_acquired', 'new_home_acquired', 'old_home_transferred', otherHomesDisposalDate];
  return items.includes(id) ? `temporary_two_homes/v1/${kind}/${id}` : undefined;
}

// Profile application precedes normal target matching. A withdrawn date no longer
// appears in required_date_roles, so match the issue before deciding its origin.
function alignDisposalIssues(input: Plan, previous: Requirement[]) {
  const current = new Map(previous.filter(r => r.scope_status === 'current').map(r => [r.issue_id, normal(r.issue_question)]));
  const retained = new Set(input.issues.map(issue => issue.id));
  const incoming = input.issues.filter(issue => !current.has(issue.id));
  if (!incoming.length) return previous;
  const outgoing = [...current].filter(([id]) => !retained.has(id));
  return previous.map(r => {
    if (retained.has(r.issue_id) || r.scope_status === 'unmapped' || !(r.profile_addition || r.had_disposal_conflict)
      || r.basis?.kind !== 'profile' || r.target.kind !== 'date' || r.target.id !== otherHomesDisposalDate) return r;
    const question = current.get(r.issue_id);
    const matches = incoming.filter(issue => normal(issue.question) === question);
    if (matches.length !== 1 || outgoing.filter(([, text]) => text === question).length !== 1) return r;
    return { ...r, issue_id: matches[0].id, issue_question: matches[0].question };
  });
}

export function profileRequirements(input: Plan, revision: number, previous: Requirement[] = []) {
  const aligned = alignDisposalIssues(input, previous);
  // Remember server additions across plan round trips only while the placeholder is untouched.
  const additions = new Map<string, ProfileAddition>();
  if (hasNoRecordedDisposalDate(input)) {
    const hasDate = input.event_dates.some(d => d.role === otherHomesDisposalDate);
    for (const issue of input.issues) {
      const old = aligned.find(r => r.issue_id === issue.id && r.scope_status === 'current'
        && r.target.kind === 'date' && r.target.id === otherHomesDisposalDate);
      if (old) {
        if (old.profile_addition && old.basis?.kind === 'profile') additions.set(issue.id, old.profile_addition);
      } else if (!issue.required_date_roles.includes(otherHomesDisposalDate)) {
        additions.set(issue.id, hasDate ? 'role' : 'role_and_date');
      }
    }
  }
  const plan = applyResearchProfiles(input, additions);
  return { plan, requirements: makeRequirements(plan, revision, aligned, additions) };
}

/** An explicit negative history and a provided disposal date cannot both be
 * accepted for the same transaction. Keep the original records for correction. */
export function disposalConflict(plan: Plan, usage?: { issue_id: string; date_roles: ReadonlySet<string> }) {
  if (disposalHistory(plan) !== 'none') return;
  const date = plan.event_dates.find(d => d.role === otherHomesDisposalDate && d.basis === 'provided');
  if (!date) return;
  const unbound = !plan.issues.some(i => i.required_date_roles.includes(otherHomesDisposalDate));
  const issue_ids = plan.issues.filter(i => i.required_fact_ids.includes('housing_timeline')
    && (i.required_date_roles.includes(otherHomesDisposalDate) || (unbound && i.profile === 'temporary_two_homes')
      || (usage?.issue_id === i.id && usage.date_roles.has(otherHomesDisposalDate)))).map(i => i.id);
  if (issue_ids.length) return { date, issue_ids };
}

function withdrawnByProfile(r: Requirement, plan: Plan) {
  if (r.target.kind !== 'date' || r.target.id !== otherHomesDisposalDate || r.basis?.kind !== 'profile'
    || !plan.issues.some(i => i.id === r.issue_id && i.profile === 'temporary_two_homes'
      && !i.required_date_roles.includes(otherHomesDisposalDate))) return false;
  if (separateDisposalDate(plan)) return true;
  // An explicit correction removes both the issue link and the event. Even a
  // blank unknown event can be a caller's own requirement and must survive.
  return confirmedNoDisposal(plan) && (!!r.profile_addition
    || (r.had_disposal_conflict === true && !plan.event_dates.some(d => d.role === otherHomesDisposalDate)));
}

type RequirementTarget = Pick<Requirement, 'issue_id' | 'issue_question' | 'target' | 'description'>;

function matchPriorRequirements(targets: RequirementTarget[], previous: Requirement[]) {
  const matches = new Map<RequirementTarget, Requirement>();
  const used = new Set<string>();
  const bind = (target: RequirementTarget, prior: Requirement) => {
    matches.set(target, prior);
    used.add(prior.requirement_id);
  };

  // Reserve exact IDs across all targets before considering text-based renames.
  for (const target of targets) {
    const same = previous.filter(r => r.issue_id === target.issue_id && r.target.kind === target.target.kind && r.target.id === target.target.id);
    const current = same.filter(r => r.scope_status === 'current');
    if (current.length === 1) bind(target, current[0]);
    else if (same.length === 1) bind(target, same[0]);
  }

  // A rename must be unambiguous on both sides. Iteration order cannot decide which
  // requirement keeps its identity if multiple new declarations fit an old one.
  // Prefer retaining one exact ID over a match based only on two descriptions.
  for (const keepOneId of [true, false]) {
    const unclaimed = previous.filter(r => !used.has(r.requirement_id));
    const fallback = targets.filter(target => !matches.has(target)).map(target => ({ target,
      candidates: unclaimed.filter(r => r.target.kind === target.target.kind
        && (!keepOneId || r.issue_id === target.issue_id || r.target.id === target.target.id)
        && (r.issue_id === target.issue_id || normal(r.issue_question) === normal(target.issue_question))
        && (r.target.id === target.target.id || target.target.kind === 'fact' && normal(r.description) === normal(target.description))),
    }));
    const candidateCounts = new Map<string, number>();
    for (const { candidates } of fallback) for (const candidate of candidates) {
      const id = candidate.requirement_id;
      candidateCounts.set(id, (candidateCounts.get(id) ?? 0) + 1);
    }
    for (const { target, candidates } of fallback) {
      if (candidates.length === 1 && candidateCounts.get(candidates[0].requirement_id) === 1) bind(target, candidates[0]);
    }
  }
  return { matches, used };
}

/** A model's required_* list registers a hypothesis, not proof that a legal condition exists. */
export function makeRequirements(plan: Plan, revision: number, previous: Requirement[] = [],
  additions?: ReadonlyMap<string, ProfileAddition>): Requirement[] {
  const issues = new Map(plan.issues.map(issue => [issue.id, issue]));
  const descriptions = new Map(plan.facts.map(fact => [fact.id, fact.description]));
  const targets = plan.issues.flatMap(issue => ([['fact', issue.required_fact_ids], ['date', issue.required_date_roles]] as const)
    .flatMap(([kind, ids]) => ids.map((id): RequirementTarget => ({
      issue_id: issue.id, issue_question: issue.question, target: { kind, id }, description: kind === 'fact' ? descriptions.get(id)! : id,
    }))));
  const { matches, used } = matchPriorRequirements(targets, previous);
  const conflict = disposalConflict(plan);
  const out = targets.map((target): Requirement => {
    const { issue_id, target: { kind, id } } = target;
    const profile = registeredProfile(issues.get(issue_id)!, kind, id);
    const disposal = profile && kind === 'date' && id === otherHomesDisposalDate;
    const added = disposal && additions?.get(issue_id);
    return { ...target, requirement_id: matches.get(target)?.requirement_id ?? randomUUID(), revision,
      scope_status: 'current', status: profile ? 'required' : 'unresolved',
      ...(added ? { profile_addition: added } : {}),
      ...(disposal && conflict?.issue_ids.includes(issue_id) ? { had_disposal_conflict: true } : {}),
      ...(profile ? { profile_key: profile, basis: { kind: 'profile', profile_key: profile } as const } : {}),
      reason: profile ? '서버가 등록한 사건 연혁 확인 항목입니다.' : '법적 필요성은 원문과 질문 범위로 평가해야 합니다.' };
  });
  for (const old of previous.filter(r => !used.has(r.requirement_id))) {
    if (withdrawnByProfile(old, plan)) {
      out.push({ ...old, revision, scope_status: 'withdrawn', status: 'not_required_for_question',
        reason: separateDisposalDate(plan) ? '처분일이 별도 거래 쟁점에 재배정되어 이 주택 쟁점의 날짜 연결을 철회했습니다.'
          : old.had_disposal_conflict ? '처분 이력 없음과 충돌했던 처분일과 해당 쟁점의 날짜 연결을 계획에서 모두 삭제해 요건을 철회했습니다.'
          : '세대 연혁에서 다른 주택 처분 이력이 없다고 명시해 프로필이 추가한 처분일 확인 항목을 철회했습니다.' });
      continue;
    }
    // Renaming/deleting a declaration cannot silently discharge an unresolved condition.
    out.push({ ...old, revision, scope_status: 'unmapped', status: 'unresolved', basis: undefined,
      reason: '계획 변경으로 연결이 끊겼습니다. 현재 질문 범위와 원문으로 철회·재연결 이유를 검토하세요.' });
  }
  return out;
}
export function requirementMissing(r: Requirement, plan: Plan) {
  if (r.scope_status === 'unmapped') return true;
  if (r.scope_status === 'withdrawn' && withdrawnByProfile(r, plan)) return false;
  return r.target.kind === 'fact' ? plan.facts.find(f => f.id === r.target.id)?.status !== 'provided'
    : !plan.event_dates.some(d => d.role === r.target.id && d.basis === 'provided' && d.precision === 'day');
}

export function effectiveRequirements(records: Requirement[], plan: Plan, revision: number, evidence: ResearchEvidence[]) {
  return records.map(r => {
    if (r.status === 'unresolved') return r;
    const basis = r.basis;
    const e = basis?.kind === 'source' ? evidence.find(e => e.evidence_id === basis.evidence_id && e.revision === revision) : undefined;
    const p = basis?.kind === 'source' ? e?.passages.find(p => p.passage_id === basis.passage_id) : undefined;
    const scopeId = r.assessment_issue_id ?? r.issue_id;
    const valid = r.revision === revision && (basis?.kind === 'profile'
      ? (r.scope_status !== 'withdrawn' || withdrawnByProfile(r, plan))
        && plan.issues.some(i => i.id === r.issue_id && registeredProfile(i, r.target.kind, r.target.id) === basis.profile_key)
      : basis?.kind === 'source' && e && hasVersionedBody(e) && e.issue_ids.includes(scopeId)
        && e.document_version === basis.version && p?.body_scope === 'body_returned' && !isContextPassage(p, p.text.slice(basis.start, basis.end))
        && (r.status !== 'not_required_for_question' || isInvestigated(evidence, scopeId, e, p.article))
        && digest(p.text.slice(basis.start, basis.end)) === basis.quote_hash);
    return valid ? r : { ...r, ...(r.scope_status === 'withdrawn' ? { scope_status: 'unmapped' as const } : {}),
      status: 'unresolved' as const, reason: '필요성 근거가 현재 revision·원문·쟁점에 유효하지 않습니다.' };
  });
}

export function assessRequirements(records: Requirement[], input: RequirementAssessmentInput[], plan: Plan,
  revision: number, evidence: ResearchEvidence[]): Requirement[] {
  if (new Set(input.map(i => i.requirement_id)).size !== input.length) throw new ServiceError(400, 'REQUIREMENT_DUPLICATE');
  const out = structuredClone(records);
  for (const change of input) {
    const r = out.find(r => r.requirement_id === change.requirement_id);
    if (!r || r.revision !== revision) throw new ServiceError(400, 'REQUIREMENT_NOT_FOUND');
    if (r.scope_status === 'withdrawn' && withdrawnByProfile(r, plan)) throw new ServiceError(409, 'REQUIREMENT_PROFILE_WITHDRAWN');
    const scope = change.scope_issue_id ?? r.issue_id;
    if (!plan.issues.some(i => i.id === scope) || r.scope_status === 'current' && scope !== r.issue_id)
      throw new ServiceError(400, 'REQUIREMENT_SCOPE_INVALID');
    if (r.profile_key && r.scope_status === 'current' && change.status !== 'required') throw new ServiceError(409, 'REQUIREMENT_PROFILE_REQUIRED');
    // A detached target has to return to the plan before it can be required or unresolved again.
    if ((r.scope_status !== 'current' && change.status !== 'not_required_for_question')
      || (r.scope_status === 'unmapped' && !change.scope_issue_id))
      throw new ServiceError(409, 'REQUIREMENT_SCOPE_RECONCILIATION_REQUIRED');
    let basis: Requirement['basis'];
    if (change.basis?.kind === 'profile') {
      if (!r.profile_key || r.profile_key !== change.basis.profile_key || change.status !== 'required')
        throw new ServiceError(400, 'REQUIREMENT_PROFILE_INVALID');
      basis = { kind: 'profile', profile_key: r.profile_key };
    } else if (change.basis?.kind === 'source') {
      const { citation, version } = change.basis, e = evidence.find(e => e.evidence_id === citation.evidence_id && e.revision === revision);
      if (!e) throw new ServiceError(409, 'REQUIREMENT_EVIDENCE_NOT_CURRENT');
      if (!hasObservedBody(e)) throw new ServiceError(409, 'REQUIREMENT_SOURCE_INCOMPLETE');
      if (!e.issue_ids.includes(scope)) throw new ServiceError(400, 'REQUIREMENT_SOURCE_SCOPE');
      if (version === 'unknown' || version !== e.document_version) throw new ServiceError(400, 'REQUIREMENT_VERSION_MISMATCH');
      const p = e.passages.find(p => p.passage_id === citation.passage_id), start = p?.text.indexOf(citation.quote) ?? -1;
      if (!p || isContextPassage(p, citation.quote) || p.body_scope !== 'body_returned' || start < 0 || citation.relation !== 'direct') throw new ServiceError(400, 'REQUIREMENT_CITATION_INVALID');
      // A refresh may flag a missing fact for investigation. Waiving the fact
      // changes the interview path and requires an investigated provision.
      if (change.status === 'not_required_for_question' && !isInvestigated(evidence, scope, e, p.article))
        throw new ServiceError(409, 'STATUTE_ARTICLE_RESEARCH_REQUIRED');
      basis = { kind: 'source', evidence_id: e.evidence_id, passage_id: p.passage_id, version,
        start, end: start + citation.quote.length, quote_hash: digest(citation.quote) };
    }
    if (change.status !== 'unresolved' && !basis) throw new ServiceError(400, 'REQUIREMENT_BASIS_REQUIRED');
    Object.assign(r, { status: change.status, basis, reason: change.reason, assessment_issue_id: scope,
      scope_status: r.scope_status === 'unmapped' ? 'withdrawn' : r.scope_status });
  }
  return out;
}
