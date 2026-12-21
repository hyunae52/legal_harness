import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const graph = flag => execFileSync(process.execPath, ['scripts/code-graph.mjs', flag], { encoding: 'utf8' });

test('the server dependency graph is current', () => graph('--check'));

test('parent paths cannot hide a runtime dependency or double-count the same module', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'law-graph-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'src', 'research.ts'), '');
  writeFileSync(join(cwd, 'src', 'usage.ts'), '');
  writeFileSync(join(cwd, 'src', 'researchBodyPolicy.ts'),
    "import '../src/research.js'; import '../src/./research.js'; new URL('../src/usage.js', import.meta.url);");
  const { edges } = JSON.parse(execFileSync(process.execPath, [resolve('scripts/code-graph.mjs'), '--json'], { cwd, encoding: 'utf8' }));
  assert.deepEqual(edges, [{ from: 'researchBodyPolicy', to: 'research', worker: false },
    { from: 'researchBodyPolicy', to: 'usage', worker: true }]);
});

test('shared source and search policies do not depend on session, review, HTTP or storage code', () => {
  const { edges } = JSON.parse(graph('--json'));
  const forbidden = new Set(['app', 'research', 'researchReview', 'researchStorage', 'researchPresentation', 'scopeCompletion',
    'researchCoverage', 'legalApplicability', 'taxLawClient', 'usage', 'outcomeStore']);
  for (const policy of ['researchBodyPolicy', 'statuteRead', 'researchSearchScope', 'researchCandidates', 'taxDocumentBody', 'molegText', 'sourceAccounting']) {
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
