import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageActor, coverageFixture, coveragePlan, coverageReview } from './fixtures/authority-provider.mjs';

const role = 'other_homes_disposed';
const pending = { role, value: null, precision: 'unknown', basis: 'unknown', source: '' };
const housing = (unknown = false) => {
  const plan = coveragePlan();
  plan.query = '다주택 보유 이후 일시적 2주택 검토';
  plan.issues[0].profile = 'temporary_two_homes';
  plan.facts.push(...['housing_timeline', 'homes_before_new_acquisition', 'housing_special_exceptions']
    .map((id, i) => ({ id, description: id, status: 'provided', value: ['다른 주택 처분 없음', '1주택', '특례 없음'][i],
      source: '최초 진술', ...(i === 0 ? { other_home_disposals: 'none' } : {}) })));
  plan.event_dates = ['old_home_acquired', role, 'new_home_acquired', 'old_home_transferred']
    .map((role, i) => ({ role, value: '202' + i + '-01-01', precision: 'day', basis: 'provided', source: '사용자 확인' }));
  plan.issues[0].required_date_roles = plan.event_dates.map(d => d.role);
  if (unknown) Object.assign(plan.event_dates.find(d => d.role === role), pending);
  return plan;
};
const answer = (f, s, answer) => f.api('answer_legal_question', s, { question_id: s.interview.next_question.question_id,
  expected_state_version: s.state_version, answer });
const reviewInput = s => {
  const input = coverageReview(s), analysis = input.analysis[0], roles = s.plan.issues[0].required_date_roles;
  analysis.issue_id = s.plan.issues[0].id;
  analysis.claims[0].fact_ids = s.plan.issues[0].required_fact_ids;
  analysis.timing = { status: 'addressed', reason: '기준일 확인', date_roles: roles };
  for (const statute of analysis.legal_basis.statutes) statute.date_roles = roles;
  return input;
};
const review = (f, s) => f.service.run('review_legal_reasoning', coverageActor, reviewInput(s));

test('an explicit correction reconciles the statement and date without discarding the date', async t => {
  const f = coverageFixture(), plan = housing();
  t.after(() => f.service.close());
  const s = await f.finish(await f.law(await f.start(plan)));
  assert.deepEqual(s.plan.facts, plan.facts);
  assert.deepEqual(s.plan.event_dates, plan.event_dates);
  assert.equal(s.interview.next_action, 'ask_user');
  assert.deepEqual(s.interview.next_question.target, { kind: 'fact', id: 'housing_timeline' });
  assert.match(s.interview.next_question.question, /2021-01-01/);
  assert.deepEqual(s.interview.next_question.issue_ids, ['case']);
  const before = await review(f, s);
  assert.equal(before.status, 'blocked');
  assert.ok(before.findings.some(x => x.code === 'HOUSING_DISPOSAL_CONFLICT' && x.issue_id === 'case'));
  const corrected = await answer(f, s, { kind: 'fact', value: '다른 주택을 처분한 뒤 새 주택 취득',
    source: '거래내역 재확인', other_home_disposals: 'reported' });
  assert.equal(corrected.revision, s.revision + 1);
  assert.equal(corrected.interview.next_question, null);
  assert.equal(corrected.plan.facts.find(x => x.id === 'housing_timeline').other_home_disposals, 'reported');
  assert.deepEqual(corrected.plan.event_dates, plan.event_dates);
  assert.equal((await review(f, await f.finish(await f.law(corrected)))).status, 'structurally_complete');
});

test('only claim-free withholding linked to the specific disposal conflict can request more information', async t => {
  const f = coverageFixture(), plan = housing();
  t.after(() => f.service.close());
  const s = await f.finish(await f.law(await f.start(plan)));
  const deferred = await answer(f, s, { kind: 'unknown', reason: '거래 내역 확인 중' });
  assert.deepEqual(deferred.plan, s.plan);
  assert.equal(deferred.interview.next_question, null);
  assert.equal(deferred.interview.next_action, 'conditional_or_withheld');
  assert.equal(deferred.interview.unresolved[0].deferred, true);
  const input = reviewInput(deferred), a = input.analysis[0];
  const check = async (expected = 'blocked') => {
    const result = await f.service.run('review_legal_reasoning', coverageActor, input);
    assert.equal(result.status, expected);
    assert.equal(result.ready_for_answer, false);
    const conflict = result.findings.find(x => x.code === 'HOUSING_DISPOSAL_CONFLICT');
    assert.equal(conflict.severity, expected);
    return result.reference_guide.gaps;
  };
  const gapId = (await check()).find(g => g.code === 'HOUSING_DISPOSAL_CONFLICT').gap_id;
  const reason = '실제 처분 여부를 확인할 때까지 유보합니다.';
  const linked = { text: reason, requirement_ids: [], gap_ids: [gapId] };
  input.scope_assessments[0].status = 'unresolved';
  input.scope_assessments[0].reason = reason;
  a.unknowns = [reason];
  a.next_queries = ['다른 주택을 실제로 처분하셨나요?'];
  a.blocking_conditions = [linked];
  a.conclusion_mode = 'conditional';
  await check();
  a.conclusion_mode = 'withheld';
  a.withholding_reason = reason;
  await check(); // The draft still makes a substantive claim.

  a.claims = [];
  input.draft_answer = reason;
  await check('needs_info');
  delete a.blocking_conditions;
  await check();
  // A different, real gap cannot stand in for this one, even if the conflict
  // is named in a separate condition with an unrelated reason.
  a.timing.date_roles = a.timing.date_roles.slice(1);
  const other = (await check()).find(g => g.code === 'DATE_ROLE_NOT_ADDRESSED');
  a.blocking_conditions = [{ ...linked, gap_ids: [other.gap_id] }, { ...linked, text: '다른 사유' }];
  await check();
});

test('the housing profile cannot claim another transaction’s date, including after explicit reassignment', async t => {
  const f = coverageFixture(), plan = housing();
  t.after(() => f.service.close());
  plan.issues.push({ id: 'separate', question: '별도 처분 거래의 신고 시기', required_fact_ids: [], required_date_roles: [role] });
  const shared = await f.start(plan);
  assert.deepEqual(shared.interview.next_question.issue_ids, ['case']);
  assert.ok(shared.plan.issues[0].required_date_roles.includes(role));
  plan.issues[0].required_date_roles = plan.issues[0].required_date_roles.filter(id => id !== role);
  const moved = await f.api('update_legal_research', shared, { plan });
  const separate = await f.start(plan);
  for (const s of [moved, separate, await f.api('update_legal_research', separate, { plan: separate.plan })]) {
    assert.equal(s.interview.next_question, null);
    assert.deepEqual(s.plan.event_dates, plan.event_dates);
    assert.ok(!s.plan.issues[0].required_date_roles.includes(role));
    assert.ok(!s.requirements.some(r => r.issue_id === 'case' && r.target.id === role && r.scope_status !== 'withdrawn'));
    assert.deepEqual(s.plan.issues[1].required_date_roles, [role]);
  }
  const restored = await f.api('update_legal_research', moved, { plan: shared.plan });
  assert.ok(restored.plan.issues[0].required_date_roles.includes(role));
  assert.deepEqual(restored.interview.next_question.issue_ids, ['case']);
});

test('an unrelated issue cannot conceal an unassigned disposal date', async t => {
  const f = coverageFixture(), plan = housing();
  t.after(() => f.service.close());
  plan.query = '일시적 2주택 확인';
  plan.issues[0].required_date_roles = plan.issues[0].required_date_roles.filter(id => id !== role);
  plan.issues.push({ id: 'other', question: '별도 신고 절차', required_fact_ids: [], required_date_roles: [] });
  const s = await f.start(plan);
  assert.deepEqual(s.interview.next_question.issue_ids, ['case']);
  assert.equal(s.interview.next_question.target.id, 'housing_timeline');
});

test('review only applies a separate disposal date to housing when that analysis uses it', async t => {
  const f = coverageFixture(), plan = housing();
  t.after(() => f.service.close());
  plan.issues[0].required_date_roles = plan.issues[0].required_date_roles.filter(id => id !== role);
  plan.issues.push({ id: 'separate', question: '별도 처분 거래의 신고 시기', required_fact_ids: [], required_date_roles: [role] });
  plan.scope_review.tracks.push({ ...plan.scope_review.tracks[0], id: 'filing', issue_id: 'separate', legal_question: plan.issues[1].question });
  const s = await f.finish(await f.api('research_legal_sources', await f.start(plan), {
    issue_ids: ['case', 'separate'], purpose: 'timing', tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' },
  }));
  const input = coverageReview(s);
  input.scope_assessments.push({ ...input.scope_assessments[0], track_id: 'filing' });
  input.analysis = s.plan.issues.map(issue => {
    const a = structuredClone(input.analysis[0]);
    a.issue_id = issue.id;
    a.claims[0].id = issue.id + '_claim';
    a.claims[0].fact_ids = issue.required_fact_ids;
    a.timing = { status: 'addressed', reason: '해당 거래 기준일', date_roles: [...issue.required_date_roles] };
    for (const statute of a.legal_basis.statutes) statute.date_roles = a.timing.date_roles;
    return a;
  });
  const submit = () => f.service.run('review_legal_reasoning', coverageActor, input);
  assert.equal((await submit()).status, 'structurally_complete');
  input.analysis[0].timing.date_roles.push(role);
  const contradiction = await submit();
  assert.equal(contradiction.status, 'blocked');
  assert.deepEqual(contradiction.findings.filter(x => x.code === 'HOUSING_DISPOSAL_CONFLICT').map(x => x.issue_id), ['case']);
});

test('answering a directly registered unknown date surfaces the contradiction on the next question', async t => {
  const f = coverageFixture(), plan = housing(true);
  t.after(() => f.service.close());
  const s = await f.start(plan);
  assert.deepEqual(s.interview.next_question.target, { kind: 'date', id: role });
  const dated = await answer(f, s, { kind: 'date', value: '2021-03-01', precision: 'day', source: '거래내역 확인' });
  assert.deepEqual(dated.interview.next_question.target, { kind: 'fact', id: 'housing_timeline' });
  assert.match(dated.interview.next_question.question, /2021-03-01/);
});

test('a single housing issue checks an unbound provided date, and accepts an explicit date correction', async t => {
  const f = coverageFixture(), plan = housing();
  t.after(() => f.service.close());
  plan.query = '일시적 2주택 확인';
  plan.issues[0].required_date_roles = plan.issues[0].required_date_roles.filter(id => id !== role);
  const s = await f.start(plan);
  assert.equal(s.interview.next_question.target.id, 'housing_timeline');
  const corrected = structuredClone(s.plan);
  corrected.event_dates = corrected.event_dates.filter(d => d.role !== role);
  const updated = await f.api('update_legal_research', s, { plan: corrected });
  assert.equal(updated.interview.next_question, null);
  assert.deepEqual(updated.plan.facts, s.plan.facts);
  assert.equal((await review(f, await f.finish(await f.law(updated)))).status, 'structurally_complete');
});

const disposal = s => s.requirements.find(r => r.issue_id === s.plan.issues[0].id && r.target.id === role);
const update = (f, s, plan) => f.api('update_legal_research', s, { plan });
function fixture(t) {
  const f = coverageFixture();
  t.after(() => f.service.close());
  return f;
}
function removeDisposal(s, keepDate = false) {
  const p = structuredClone(s.plan);
  p.issues[0].required_date_roles = p.issues[0].required_date_roles.filter(id => id !== role);
  if (!keepDate) p.event_dates = p.event_dates.filter(d => d.role !== role);
  return p;
}

for (const via of ['plan', 'interview']) test('correcting a conflicting date from the ' + via + ' survives issue renaming', async t => {
  const f = fixture(t);
  let s = await f.start(housing(via === 'interview'));
  if (via === 'interview') s = await answer(f, s, { kind: 'date', value: '2021-01-01', precision: 'day', source: '사용자 확인' });
  assert.equal(s.interview.next_question.target.id, 'housing_timeline');
  assert.equal(disposal(s).profile_addition, undefined);
  const id = disposal(s).requirement_id;
  const corrected = await update(f, s, removeDisposal(s));
  const saved = await update(f, corrected, corrected.plan);
  const p = structuredClone(saved.plan);
  p.issues[0].id = p.scope_review.tracks[0].issue_id = 'renamed';
  const renamed = await update(f, saved, p);
  for (const state of [corrected, saved, renamed]) {
    const r = disposal(state);
    assert.equal(r.requirement_id, id);
    assert.equal(r.scope_status, 'withdrawn');
    assert.equal(r.status, 'not_required_for_question');
    assert.equal(r.missing, false);
    assert.equal(state.interview.next_question, null);
    assert.equal(state.interview.assessment_pending_count, 0);
  }
  const done = await f.finish(await f.api('research_legal_sources', renamed, { issue_ids: ['renamed'], purpose: 'timing',
    tool: 'get_law_text', arguments: { lawId: '100', jo: '제1조' } }));
  assert.equal((await review(f, done)).status, 'structurally_complete');
});

test('an explicitly re-registered unknown date reopens the corrected requirement', async t => {
  const f = fixture(t), start = await f.start(housing());
  const corrected = await update(f, start, removeDisposal(start));
  const restored = await update(f, corrected, housing(true));
  for (const s of [restored, await update(f, restored, restored.plan)]) {
    assert.equal(disposal(s).requirement_id, disposal(start).requirement_id);
    assert.equal(disposal(s).scope_status, 'current');
    assert.equal(s.interview.next_question.target.id, role);
  }
});

test('dropping a role alone or removing an unconfirmed date is not a correction of a known conflict', async t => {
  const f = fixture(t);
  for (const [unknown, keepDate] of [[true, false], [true, true], [false, true]]) {
    const s = await f.start(housing(unknown));
    const revised = await update(f, s, removeDisposal(s, keepDate));
    assert.notEqual(disposal(revised).scope_status, 'withdrawn');
    if (keepDate) assert.deepEqual(revised.plan.event_dates, s.plan.event_dates);
    if (!unknown) assert.equal(revised.interview.next_question.target.id, 'housing_timeline');
  }
  const start = await f.start(housing()), unlinked = removeDisposal(start, true);
  Object.assign(unlinked.event_dates.find(d => d.role === role), pending);
  assert.notEqual(disposal(await update(f, start, unlinked)).scope_status, 'withdrawn');
});

test('removing a conflicting date does not discharge an independently sourced requirement', async t => {
  const f = fixture(t), start = await f.law(await f.start(housing()));
  const e = start.evidence[0], p = e.passages[0];
  const assessed = await f.api('update_legal_research', start, { requirement_assessments: [{
    requirement_id: disposal(start).requirement_id, status: 'required', reason: '별도 원문 근거',
    basis: { kind: 'source', version: e.document_version, citation: { evidence_id: e.evidence_id,
      passage_id: p.passage_id, quote: p.text, relation: 'direct', reason: '조문 확인' } },
  }] });
  assert.equal(disposal(assessed).basis.kind, 'source');
  assert.equal(disposal(await update(f, assessed, removeDisposal(assessed))).scope_status, 'unmapped');
});
