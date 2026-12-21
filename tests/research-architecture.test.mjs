import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

const graph = flag => execFileSync(process.execPath, ['scripts/code-graph.mjs', flag], { encoding: 'utf8' });

test('the server dependency graph is current', () => graph('--check'));

test('shared source and search policies do not depend on session, review, HTTP or storage code', () => {
  const { edges } = JSON.parse(graph('--json'));
  const forbidden = new Set(['app', 'research', 'researchReview', 'researchStorage', 'researchPresentation', 'scopeCompletion',
    'researchCoverage', 'legalApplicability', 'taxLawClient', 'usage', 'outcomeStore']);
  for (const policy of ['researchBodyPolicy', 'researchSearchScope', 'researchCandidates', 'taxDocumentBody', 'molegText', 'sourceAccounting']) {
    const seen = new Set();
    const visit = (name, path) => {
      assert.ok(!forbidden.has(name), [...path, name].join(' → '));
      if (seen.has(name)) return;
      seen.add(name);
      for (const edge of edges.filter(e => e.from === name)) visit(edge.to, [...path, name]);
    };
    visit(policy, []);
  }
});
