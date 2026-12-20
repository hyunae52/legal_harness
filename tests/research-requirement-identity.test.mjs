import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageFixture } from './fixtures/authority-provider.mjs';

const planWithFacts = (...ids) => ({
  query: '합성 연구',
  issues: [{ id: 'case', question: '합성 요건', required_fact_ids: ids, required_date_roles: [] }],
  facts: ids.map(id => ({ id, description: '같은 사실 설명', status: 'unknown', value: null, source: '' })),
  event_dates: [],
});
const byTarget = state => Object.fromEntries(state.requirements.filter(r => r.scope_status === 'current')
  .map(r => [r.issue_id + ':' + r.target.id, r.requirement_id]));

test('I5: exact fact and issue IDs survive repeated plan updates with equal descriptions', async t => {
  const f = coverageFixture(); t.after(() => f.service.close());
  const plan = planWithFacts('first', 'second');
  plan.issues.push({ ...plan.issues[0], id: 'other' });
  let state = await f.start(plan);
  const originalIds = byTarget(state);
  assert.equal(new Set(Object.values(originalIds)).size, 4);

  for (let n = 0; n < 3; n++) {
    const replacement = structuredClone(state.plan);
    replacement.issues.reverse();
    for (const issue of replacement.issues) issue.required_fact_ids.reverse();
    state = await f.api('update_legal_research', state, { plan: replacement });
    assert.deepEqual(byTarget(state), originalIds);
    assert.equal(state.requirements.length, 4);
    assert.equal(state.interview.assessment_pending_count, 4);
    assert.deepEqual(state.requirement_history.at(-1).changes, []);
  }
});

test('I5: exact IDs are reserved before new or renamed declarations are considered', async t => {
  const f = coverageFixture(); t.after(() => f.service.close());
  let state = await f.start(planWithFacts('original'));
  const originalId = byTarget(state)['case:original'];
  state = await f.api('update_legal_research', state, { plan: planWithFacts('inserted', 'original') });
  const insertedId = byTarget(state)['case:inserted'];
  assert.equal(byTarget(state)['case:original'], originalId);
  assert.notEqual(insertedId, originalId);
  assert.equal(state.requirements.length, 2);

  state = await f.api('update_legal_research', state, { plan: planWithFacts('renamed', 'inserted') });
  assert.deepEqual(byTarget(state), { 'case:renamed': originalId, 'case:inserted': insertedId });
  assert.equal(state.requirements.length, 2);

  state = await f.api('update_legal_research', state, { plan: planWithFacts('newOne', 'newTwo', 'inserted') });
  const ids = byTarget(state);
  assert.equal(ids['case:inserted'], insertedId);
  assert.notEqual(ids['case:newOne'], originalId);
  assert.notEqual(ids['case:newTwo'], originalId);
  assert.ok(state.requirements.some(r => r.requirement_id === originalId && r.scope_status === 'unmapped'));
});
