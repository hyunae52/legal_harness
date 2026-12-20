import { ResearchPlan, type Plan } from './researchContracts.js';

export const otherHomesDisposalDate = 'other_homes_disposed';

export function hasOneHomeBeforeAcquisition(plan: Plan) {
  const before = plan.facts.find(f => f.id === 'homes_before_new_acquisition');
  return before?.status === 'provided' && /^(?:정확히\s*)?(?:1|1주택|1채)$/.test(before.value?.trim() ?? '');
}

/** Facts are requested, never invented from an anticipated legal answer. */
export function applyResearchProfiles(input: Plan): Plan {
  const plan = structuredClone(input);
  const facts = [
    ['housing_timeline', '세대 전체 주택의 취득·처분 순서 및 각 시점 주택 수'],
    ['homes_before_new_acquisition', '신규주택 취득 직전 세대의 실제 주택 수와 그 산정 근거'],
    ['housing_special_exceptions', '상속·혼인·등록임대 등 별도 특례에 해당할 사실의 유무'],
  ];
  const dates = ['old_home_acquired', 'new_home_acquired', 'old_home_transferred'];
  const knownSingle = hasOneHomeBeforeAcquisition(plan);
  const disposalDate = plan.event_dates.find(d => d.role === otherHomesDisposalDate);
  const emptyDisposalDate = disposalDate?.basis === 'unknown' && disposalDate.source === '';
  let removedDisposalRole = false;
  for (const issue of plan.issues) {
    if (issue.profile !== 'temporary_two_homes' && !/일시적\s*2주택|마지막\s*2주택/.test(issue.question + (plan.issues.length === 1 ? ' ' + plan.query : ''))) continue;
    issue.profile = 'temporary_two_homes';
    for (const [id, description] of facts) {
      if (!plan.facts.some(f => f.id === id)) plan.facts.push({ id, description, status: 'unknown', value: null, source: '' });
      if (!issue.required_fact_ids.includes(id)) issue.required_fact_ids.push(id);
    }
    // A later answer can invalidate the profile's empty placeholder. Keep recorded history.
    if (knownSingle && emptyDisposalDate && issue.required_date_roles.includes(otherHomesDisposalDate)) {
      issue.required_date_roles = issue.required_date_roles.filter(role => role !== otherHomesDisposalDate);
      removedDisposalRole = true;
    }
    const applicableDates = !knownSingle && /다주택|[3-9]\s*주택|마지막\s*2주택/.test(plan.query + ' ' + issue.question)
      ? [...dates, otherHomesDisposalDate] : dates;
    for (const role of applicableDates) {
      if (!plan.event_dates.some(d => d.role === role)) plan.event_dates.push({ role, value: null, precision: 'unknown', basis: 'unknown', source: '' });
      if (!issue.required_date_roles.includes(role)) issue.required_date_roles.push(role);
    }
  }
  if (removedDisposalRole && !plan.issues.some(issue => issue.required_date_roles.includes(otherHomesDisposalDate))) {
    plan.event_dates = plan.event_dates.filter(d => d.role !== otherHomesDisposalDate);
  }
  return ResearchPlan.parse(plan);
}
