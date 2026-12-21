import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageFixture } from './fixtures/authority-provider.mjs';

const role = 'other_homes_disposed';
const disposal = state => state.requirements.find(r => r.target.id === role);
const housingPlan = () => ({
  query: '다주택 처분 후 마지막 2주택의 일시적 2주택 비과세',
  issues: [{ id: 'case', question: '일시적 2주택 비과세', required_fact_ids: [], required_date_roles: [] }],
  facts: [], event_dates: [],
});
const renamed = (f, state) => {
  const plan = structuredClone(state.plan);
  plan.issues[0].id = 'renamed';
  return f.api('update_legal_research', state, { plan });
};
const confirmNone = (f, state) => {
  const question = state.interview.next_question;
  assert.equal(question.target.id, 'housing_timeline');
  return f.api('answer_legal_question', state, {
    question_id: question.question_id, expected_state_version: state.state_version,
    answer: { kind: 'fact', value: '다른 주택 처분 없음', source: '합성 진술', other_home_disposals: 'none' },
  });
};

for (const order of ['rename-first', 'answer-first']) {
  test('automatic disposal-date withdrawal survives an issue ID change (' + order + ')', async t => {
    const f = coverageFixture(); t.after(() => f.service.close());
    const start = await f.start(housingPlan());
    const end = order === 'rename-first'
      ? await confirmNone(f, await renamed(f, start)) : await renamed(f, await confirmNone(f, start));
    const r = disposal(end);
    assert.equal(r.requirement_id, disposal(start).requirement_id);
    assert.equal(r.issue_id, 'renamed');
    assert.equal(r.profile_addition, 'role_and_date');
    assert.equal(r.status, 'not_required_for_question');
    assert.equal(r.scope_status, 'withdrawn');
    assert.equal(r.missing, false);
    assert.ok(!end.plan.event_dates.some(d => d.role === role));
    assert.ok(!end.interview.unresolved.some(q => q.target.id === role));
    assert.ok(!end.interview.assessment_pending.some(q => q.target.id === role));

    const corrected = structuredClone(end.plan);
    Object.assign(corrected.facts.find(fact => fact.id === 'housing_timeline'),
      { value: '다른 주택 처분 이력 정정', other_home_disposals: 'reported' });
    const restored = await f.api('update_legal_research', end, { plan: corrected });
    assert.equal(disposal(restored).requirement_id, r.requirement_id);
    assert.ok(restored.interview.unresolved.some(q => q.target.id === role));
  });
}

test('a renamed issue preserves the caller’s explicit date and date role', async t => {
  const f = coverageFixture(); t.after(() => f.service.close());
  const plan = housingPlan();
  plan.issues[0].required_date_roles.push(role);
  plan.event_dates.push({ role, precision: 'unknown', basis: 'unknown', value: null, source: '' });
  const end = await confirmNone(f, await renamed(f, await f.start(plan)));
  assert.equal(disposal(end).profile_addition, undefined);
  assert.deepEqual(end.plan.event_dates.find(d => d.role === role), plan.event_dates[0]);
  assert.ok(end.interview.unresolved.some(q => q.target.id === role));
});

test('splitting one housing issue into identical questions cannot transfer automatic withdrawal', async t => {
  const f = coverageFixture(); t.after(() => f.service.close());
  const start = await f.start(housingPlan());
  const plan = structuredClone(start.plan);
  plan.issues = ['left', 'right'].map(id => ({ ...plan.issues[0], id }));
  const split = await f.api('update_legal_research', start, { plan });
  const end = await confirmNone(f, split);
  assert.ok(end.plan.issues.every(issue => issue.required_date_roles.includes(role)));
  assert.ok(end.requirements.filter(r => r.target.id === role && r.scope_status === 'current')
    .every(r => !r.profile_addition && r.status === 'required'));
});
