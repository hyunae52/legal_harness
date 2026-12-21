import assert from 'node:assert/strict';
import test from 'node:test';
import { reasoningFixture, reasoningInput, review, status } from './fixtures/reasoning-v2.mjs';

test('v2 opposition links must come from the current revision’s counter searches', async t => {
  const f = await reasoningFixture(); t.after(() => f.service.close());
  const prior = f.input.analysis[0].strongest_opposition.search_attempt_ids;
  assert.ok(prior.length > 0);
  const plan = structuredClone(f.state.plan);
  plan.issues[0].question += ' 수정';
  const changed = await f.api('update_legal_research', f.state, { plan });
  const s = await f.finish(await f.law(changed));
  const input = reasoningInput(s);
  const current = input.analysis[0].strongest_opposition.search_attempt_ids;
  assert.ok(current.length > 0 && current.every(id => !prior.includes(id)));

  for (const ids of [prior, [...current, ...prior]]) {
    input.analysis[0].strongest_opposition.search_attempt_ids = ids;
    await assert.rejects(review(f, input), { status: 400, code: 'REASONING_REFERENCE_INVALID' });
    assert.equal((await status(f)).state_version, s.state_version);
  }
  input.analysis[0].strongest_opposition.search_attempt_ids = current;
  assert.equal((await review(f, input)).status, 'structurally_complete');
});

test('an accepted current page can support a draft while follow-up searches still block completion', async t => {
  const f = await reasoningFixture(); t.after(() => f.service.close());
  const plan = structuredClone(f.state.plan);
  plan.issues[0].question += ' 수정';
  const revised = await f.api('update_legal_research', f.state, { plan });
  const anchored = await f.law(revised);
  const step = anchored.coverage.obligations.find(o => o.purpose === 'counter').next_step;
  const current = await f.api('research_legal_sources', anchored, {
    tool: step.tool, arguments: step.arguments, purpose: step.purpose, issue_ids: step.issue_ids,
  });
  const counter = current.coverage.obligations.find(o => o.purpose === 'counter');
  assert.ok(counter.next_step);
  assert.deepEqual(counter.attempt_ids, [current.attempts.at(-1).attempt_id]);
  const result = await review(f, reasoningInput(current));
  assert.ok(result.findings.some(finding => finding.code === 'COUNTER_RESEARCH_REQUIRED'));
  assert.equal(result.ready_for_answer, false);
});

test('a superseded counter receipt cannot replace a currently accepted page within one revision', async t => {
  const f = await reasoningFixture(); t.after(() => f.service.close());
  const prior = f.input.analysis[0].strongest_opposition.search_attempt_ids;
  const first = f.state.attempts.find(a => a.attempt_id === prior[0]);
  const call = f.calls.find(c => c.name === first.tool && c.args.query === first.search.query);
  const s = await f.api('research_legal_sources', f.state, {
    issue_ids: ['case'], purpose: 'counter', tool: call.name, arguments: call.args,
  });
  const updated = reasoningInput(s);
  assert.ok(!updated.analysis[0].strongest_opposition.search_attempt_ids.includes(first.attempt_id));
  await assert.rejects(review(f), { status: 400, code: 'REASONING_REFERENCE_INVALID' });
  assert.equal((await review(f, updated)).status, 'structurally_complete');
});
