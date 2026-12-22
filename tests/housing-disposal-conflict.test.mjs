import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageActor, coverageFixture, coveragePlan, coverageReview } from './fixtures/authority-provider.mjs';

const role = 'other_homes_disposed';
const housing = () => {
  const plan = coveragePlan();
  plan.query = '다주택 보유 이후 일시적 2주택 검토';
  plan.issues[0].profile = 'temporary_two_homes';
  plan.facts.push(...['housing_timeline', 'homes_before_new_acquisition', 'housing_special_exceptions']
    .map((id, i) => ({ id, description: id, status: 'provided', value: ['다른 주택 처분 없음', '1주택', '특례 없음'][i],
      source: '최초 진술', ...(i === 0 ? { other_home_disposals: 'none' } : {}) })));
  plan.event_dates = ['old_home_acquired', role, 'new_home_acquired', 'old_home_transferred']
    .map((role, i) => ({ role, value: '202' + i + '-01-01', precision: 'day', basis: 'provided', source: '사용자 확인' }));
  plan.issues[0].required_date_roles = plan.event_dates.map(d => d.role);
  return plan;
};
const answer = (f, s, answer) => f.api('answer_legal_question', s, { question_id: s.interview.next_question.question_id,
  expected_state_version: s.state_version, answer });
const review = (f, s) => {
  const input = coverageReview(s), analysis = input.analysis[0], roles = s.plan.issues[0].required_date_roles;
  analysis.claims[0].fact_ids = s.plan.issues[0].required_fact_ids;
  analysis.timing = { status: 'addressed', reason: '기준일 확인', date_roles: roles };
  for (const statute of analysis.legal_basis.statutes) statute.date_roles = roles;
  return f.service.run('review_legal_reasoning', coverageActor, input);
};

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

test('deferring a conflicting history keeps both inputs and cannot satisfy review', async t => {
  const f = coverageFixture(), plan = housing();
  t.after(() => f.service.close());
  const s = await f.finish(await f.law(await f.start(plan)));
  const deferred = await answer(f, s, { kind: 'unknown', reason: '거래 내역 확인 중' });
  assert.deepEqual(deferred.plan, s.plan);
  assert.equal(deferred.interview.next_question, null);
  assert.equal(deferred.interview.unresolved[0].deferred, true);
  const result = await review(f, deferred);
  assert.equal(result.status, 'blocked');
  assert.ok(result.findings.some(x => x.code === 'HOUSING_DISPOSAL_CONFLICT'));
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
  const f = coverageFixture(), plan = housing();
  t.after(() => f.service.close());
  const date = plan.event_dates.find(d => d.role === role);
  Object.assign(date, { value: null, precision: 'unknown', basis: 'unknown', source: '' });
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
