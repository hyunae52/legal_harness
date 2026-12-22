import { ResearchPlan, type Plan } from './researchContracts.js';

export const otherHomesDisposalDate = 'other_homes_disposed';
export type ProfileAddition = 'role' | 'role_and_date';

export function disposalHistory(plan: Plan) {
  return plan.facts.find(f => f.id === 'housing_timeline' && f.status === 'provided')?.other_home_disposals;
}

export function hasNoRecordedDisposalDate(plan: Plan) {
  const date = plan.event_dates.find(d => d.role === otherHomesDisposalDate);
  return !date || date.basis === 'unknown' && date.source === '';
}

export function confirmedNoDisposal(plan: Plan) {
  return disposalHistory(plan) === 'none' && hasNoRecordedDisposalDate(plan);
}

function housingIssue(plan: Plan, issue: Plan['issues'][number]) {
  return issue.profile === 'temporary_two_homes'
    || /일시적\s*2주택|마지막\s*2주택/.test(issue.question + (plan.issues.length === 1 ? ' ' + plan.query : ''));
}

/** A date assigned to another transaction must not be added to the housing
 * timeline by the profile. Explicit links on either issue remain intact. */
export function separateDisposalDate(plan: Plan) {
  return disposalHistory(plan) === 'none'
    && plan.event_dates.some(d => d.role === otherHomesDisposalDate && d.basis === 'provided')
    && plan.issues.some(i => i.required_date_roles.includes(otherHomesDisposalDate)
      && !housingIssue(plan, i) && !i.required_fact_ids.includes('housing_timeline'));
}

/** Facts are requested, never invented from an anticipated legal answer. */
export function applyResearchProfiles(input: Plan, additions: ReadonlyMap<string, ProfileAddition> = new Map()): Plan {
  const plan = structuredClone(input);
  const facts = [
    ['housing_timeline', '세대 전체 주택의 취득·처분 순서, 각 시점 주택 수와 다른 주택 처분 이력 유무'],
    ['homes_before_new_acquisition', '신규주택 취득 직전 세대의 실제 주택 수와 그 산정 근거'],
    ['housing_special_exceptions', '상속·혼인·등록임대 등 별도 특례에 해당할 사실의 유무'],
  ];
  const dates = ['old_home_acquired', 'new_home_acquired', 'old_home_transferred'];
  const noDisposal = confirmedNoDisposal(plan);
  const separateDate = separateDisposalDate(plan);
  let removePlaceholder = false;
  for (const issue of plan.issues) {
    if (!housingIssue(plan, issue)) continue;
    issue.profile = 'temporary_two_homes';
    for (const [id, description] of facts) {
      if (!plan.facts.some(f => f.id === id)) plan.facts.push({ id, description, status: 'unknown', value: null, source: '' });
      if (!issue.required_fact_ids.includes(id)) issue.required_fact_ids.push(id);
    }
    // Acquisition-time ownership says nothing about earlier disposals. Only retract
    // an unchanged server addition, never a caller's own undated declaration.
    const added = additions.get(issue.id);
    if (noDisposal && added) {
      issue.required_date_roles = issue.required_date_roles.filter(role => role !== otherHomesDisposalDate);
      if (added === 'role_and_date') removePlaceholder = true;
    }
    const possibleDisposal = disposalHistory(plan) === 'reported' || /다주택|[3-9]\s*주택|마지막\s*2주택/.test(plan.query + ' ' + issue.question);
    const applicableDates = !noDisposal && !separateDate && possibleDisposal ? [...dates, otherHomesDisposalDate] : dates;
    for (const role of applicableDates) {
      if (!plan.event_dates.some(d => d.role === role)) plan.event_dates.push({ role, value: null, precision: 'unknown', basis: 'unknown', source: '' });
      if (!issue.required_date_roles.includes(role)) issue.required_date_roles.push(role);
    }
  }
  if (removePlaceholder && !plan.issues.some(issue => issue.required_date_roles.includes(otherHomesDisposalDate))) {
    plan.event_dates = plan.event_dates.filter(d => d.role !== otherHomesDisposalDate);
  }
  return ResearchPlan.parse(plan);
}
