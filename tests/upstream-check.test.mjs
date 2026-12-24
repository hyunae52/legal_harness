import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { checkUpstreams, fetchMetadata, readInstalled, saveReport } from '../scripts/check-upstreams.mjs';

const installed = { law: { version: '4.13.0' },
  taxlaw: { version: '2.1.5', commit: 'a'.repeat(40), repository: 'zisu17/korean-taxlaw-mcp' } };
const stamp = '2026-09-22T00:00:00.000Z';
function requests({ latest = '4.13.0', law = 'b'.repeat(40), tax = installed.taxlaw.commit,
  taxVersion = installed.taxlaw.version, prerelease = false, failure } = {}) {
  return async url => {
    if (failure?.(url)) throw new Error('HTTP_404');
    if (url.endsWith('/releases/latest')) return { tag_name: `v${taxVersion}`, draft: false, prerelease };
    if (url.includes('/zisu17/') && url.endsWith(`/git/ref/tags/v${taxVersion}`)) {
      return { ref: `refs/tags/v${taxVersion}`, object: { type: 'commit', sha: tax } };
    }
    if (url.endsWith('/latest')) return { name: 'korean-law-mcp', version: latest, gitHead: law };
    if (url.includes('/4.13.0')) return { name: 'korean-law-mcp', version: '4.13.0', gitHead: 'b'.repeat(40) };
    assert.match(url, /chrisryugj\/korean-law-mcp\/commits\?/);
    return [{ sha: law }];
  };
}
const check = (request, previous) => checkUpstreams(installed, previous, { request, now: () => stamp });
const tagUrl = 'https://api.github.com/repos/chrisryugj/korean-law-mcp/git/ref/tags/v4.13.0';
function withoutGitHead({ tagCommit = 'b'.repeat(40), annotated = false, ...options } = {}) {
  const normal = requests(options), tagSha = '1'.repeat(40);
  return async url => {
    if (url === tagUrl) return { ref: 'refs/tags/v4.13.0',
      object: { type: annotated ? 'tag' : 'commit', sha: annotated ? tagSha : tagCommit, url: 'https://untrusted.test/' } };
    if (url === `https://api.github.com/repos/chrisryugj/korean-law-mcp/git/tags/${tagSha}`) {
      return { sha: tagSha, tag: 'v4.13.0', object: { type: 'commit', sha: tagCommit } };
    }
    const result = await normal(url);
    if (url.startsWith('https://registry.npmjs.org/')) delete result.gitHead;
    return result;
  };
}

test('missing npm gitHead uses an explicit official release-tag baseline without inventing npm provenance', async () => {
  const result = await check(withoutGitHead());
  assert.equal(result.status, 'current');
  assert.deepEqual(result.candidates, []);
  assert.equal(result.sources.law_installed.value.commit, null);
  assert.deepEqual(result.sources.law_release_tag.value, { version: '4.13.0', commit: 'b'.repeat(40), basis: 'release_tag' });
  assert.equal((await check(requests())).sources.law_release_tag, undefined);
});

test('release-tag fallback still detects new npm releases and repository changes', async () => {
  const result = await check(withoutGitHead({ latest: '4.13.1', law: 'c'.repeat(40) }));
  assert.equal(result.status, 'updates_available');
  assert.deepEqual(result.candidates.map(c => c.kind), ['npm_release', 'repository_change']);
  assert.ok(result.candidates.every(c => c.activation === 'human_review_required'));
});

test('annotated release tags resolve only through the fixed official repository', async () => {
  const request = withoutGitHead({ annotated: true }), urls = [];
  const result = await check(async url => { urls.push(url); return request(url); });
  assert.equal(result.status, 'current');
  assert.equal(result.sources.law_release_tag.value.commit, 'b'.repeat(40));
  assert.ok(urls.some(url => url.endsWith('/git/tags/' + '1'.repeat(40))));
  assert.ok(urls.every(url => !url.includes('untrusted.test')));
});

test('unavailable or malformed release tags cannot falsely report current', async () => {
  for (const bad of [null, { ref: 'refs/tags/v4.12.0', object: { type: 'commit', sha: 'b'.repeat(40) } },
    { ref: 'refs/tags/v4.13.0', object: { type: 'blob', sha: 'b'.repeat(40) } },
    { ref: 'refs/tags/v4.13.0', object: { type: 'commit', sha: 'invalid' } }]) {
    const request = withoutGitHead();
    const result = await check(async url => {
      if (url === tagUrl) { if (bad === null) throw new Error('HTTP_404'); return bad; }
      return request(url);
    });
    assert.equal(result.status, 'partial');
    assert.equal(result.sources.law_release_tag.value, null);
    assert.equal(result.candidates[0].kind, 'repository_baseline_unknown');
  }
});

test('a moved or unavailable tag preserves the observed baseline and does not hide changes', async () => {
  const previous = await check(withoutGitHead());
  const moved = await check(withoutGitHead({ tagCommit: 'c'.repeat(40), law: 'c'.repeat(40) }), previous);
  assert.equal(moved.status, 'partial');
  assert.equal(moved.sources.law_release_tag.error, 'RELEASE_TAG_CHANGED');
  assert.equal(moved.sources.law_release_tag.value.commit, 'b'.repeat(40));
  assert.equal(moved.candidates[0].kind, 'repository_change');
  const request = withoutGitHead({ law: 'c'.repeat(40) });
  const unavailable = await check(async url => { if (url === tagUrl) throw new Error('HTTP_404'); return request(url); }, previous);
  assert.equal(unavailable.status, 'partial');
  assert.equal(unavailable.sources.law_release_tag.last_success_at, stamp);
  assert.equal(unavailable.candidates[0].commit, 'c'.repeat(40));
});

test('release-tag baselines never cross installed package versions', async () => {
  const previous = await check(withoutGitHead()), request = withoutGitHead();
  const next = { ...installed, law: { version: '4.13.1' } };
  const result = await checkUpstreams(next, previous, { request: async url => {
    if (url === 'https://registry.npmjs.org/korean-law-mcp/4.13.1') return { name: 'korean-law-mcp', version: '4.13.1' };
    if (url.endsWith('/git/ref/tags/v4.13.1')) throw new Error('HTTP_404');
    return request(url);
  } });
  assert.equal(result.status, 'partial');
  assert.equal(result.sources.law_release_tag.value, null);
  assert.equal(result.candidates[0].kind, 'repository_baseline_unknown');
});

test('daily upstream check detects npm, law repository changes and official tax releases', async () => {
  const result = await check(requests({ latest: '4.13.1', law: 'c'.repeat(40),
    tax: 'd'.repeat(40), taxVersion: '2.1.6' }));
  assert.equal(result.status, 'updates_available');
  assert.equal(result.candidates.length, 3);
  assert.ok(result.candidates.every(c => c.validation === 'pending' && c.activation === 'human_review_required'));
  assert.deepEqual(result.policy, { metadata_only: true, installs: false, production_restarts: false });
});

test('private repos preserve last known candidates and do not mask fresh npm changes', async () => {
  const previous = await check(requests({ latest: '4.13.1', law: 'c'.repeat(40),
    tax: 'd'.repeat(40), taxVersion: '2.1.6' }));
  const result = await check(requests({ latest: '4.13.2', failure: url => url.includes('api.github.com') }), previous);
  assert.equal(result.status, 'partial');
  assert.equal(result.candidates.find(c => c.kind === 'npm_release').version, '4.13.2');
  const tax = result.candidates.find(c => c.provider === 'korean-taxlaw-mcp');
  assert.equal(tax.commit, 'd'.repeat(40));
  assert.equal(tax.source_status, 'unavailable');
  assert.equal(tax.last_confirmed_at, stamp);
  assert.deepEqual(result.installed, installed);
});

test('registry and repo outage on first run is unavailable, never falsely current', async () => {
  const result = await check(async () => { throw new Error('upstream response with secrets'); });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.candidates, []);
  assert.ok(Object.values(result.sources).every(source => source.value === null && source.error === 'FETCH_FAILED'));
  assert.doesNotMatch(JSON.stringify(result), /with secrets/);
});

test('unchanged or older registry version does not propose a downgrade; repo-only edits remain visible', async () => {
  assert.equal((await check(requests())).status, 'current');
  const older = await check(requests({ latest: '4.12.9' }));
  assert.deepEqual(older.candidates, []);
  const changed = await check(requests({ law: 'e'.repeat(40) }));
  assert.deepEqual(changed.candidates.map(c => c.kind), ['repository_change']);
});

test('invalid metadata cannot become a candidate and HTTP bodies are size bounded', async () => {
  const result = await check(async url => url.includes('registry') ? { name: 'other', version: '4.14.0' } : [{ sha: 'not-a-sha' }]);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.candidates, []);
  await assert.rejects(fetchMetadata('https://example.test', async () => new Response('x'.repeat(512 * 1024 + 1))), /RESPONSE_TOO_LARGE/);
  await assert.rejects(fetchMetadata('https://example.test', async () => new Response('private', { status: 404 })), /HTTP_404/);
});

test('a newly deployed installed version cannot reuse the prior installed commit baseline', async () => {
  const previous = await check(requests());
  const next = { ...installed, law: { version: '4.13.1' } };
  const result = await checkUpstreams(next, previous, { request: async () => { throw new Error('HTTP_404'); } });
  assert.equal(result.sources.law_installed.value, null);
  assert.equal(result.sources.law_installed.status, 'unavailable');
});

test('legacy fork installations compare to official releases without proposing a rollback', async () => {
  const fork = { ...installed,
    taxlaw: { version: '2.1.4.post2', commit: 'f'.repeat(40), repository: 'hyunae52/korean-taxlaw-mcp' } };
  const older = await checkUpstreams(fork, {}, { request: requests({ taxVersion: '2.1.4' }) });
  assert.equal(older.status, 'current');
  assert.deepEqual(older.candidates, []);
  const result = await checkUpstreams(fork, {}, { request: requests(), now: () => stamp });
  const candidate = result.candidates.find(c => c.provider === 'korean-taxlaw-mcp');
  assert.equal(candidate.kind, 'github_release');
  assert.equal(candidate.commit, installed.taxlaw.commit);
  assert.equal(candidate.repository, installed.taxlaw.repository);
});

test('official tax watch reads release metadata and the stable tag without reading HEAD', async () => {
  const seen = [];
  const request = requests({ taxVersion: '2.1.6', tax: 'd'.repeat(40) });
  const result = await check(url => { seen.push(url); return request(url); });
  assert.equal(result.candidates[0].activation, 'human_review_required');
  assert.deepEqual(seen.filter(url => url.includes('korean-taxlaw-mcp')), [
    'https://api.github.com/repos/zisu17/korean-taxlaw-mcp/releases/latest',
    'https://api.github.com/repos/zisu17/korean-taxlaw-mcp/git/ref/tags/v2.1.6',
  ]);
});

test('tax watch flags moved tags and prereleases with their prior provenance', async () => {
  const pinnedMoved = await check(requests({ tax: 'd'.repeat(40) }));
  assert.equal(pinnedMoved.status, 'partial');
  assert.equal(pinnedMoved.sources.taxlaw_release.error, 'RELEASE_TAG_CHANGED');
  assert.deepEqual(pinnedMoved.candidates, []);
  const previous = await check(requests({ taxVersion: '2.1.6', tax: 'd'.repeat(40) }));
  for (const options of [{ tax: 'f'.repeat(40) }, { prerelease: true }]) {
    const result = await check(requests({ taxVersion: '2.1.6', ...options }), previous);
    assert.equal(result.status, 'partial');
    assert.equal(result.candidates[0].source_status, 'unavailable');
    assert.equal(result.candidates[0].commit, 'd'.repeat(40));
  }
});

test('report persistence leaves runtime manifests intact; changed pinned provider refuses checks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'taxlab-upstream-watch-'));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(dirname(target), await realpath(tmpdir()));
    assert.ok(basename(target).startsWith('taxlab-upstream-watch-'));
    await rm(target, { recursive: true, force: true });
  });
  await mkdir(join(root, 'upstreams'));
  await mkdir(join(root, 'law', 'build'), { recursive: true });
  await writeFile(join(root, 'law', 'package.json'), JSON.stringify({ name: 'korean-law-mcp', version: '4.13.0' }));
  const lawFile = join(root, 'law.json'), taxFile = join(root, 'tax.json'), pinFile = join(root, 'upstreams/korean-taxlaw-mcp.json');
  const lawText = JSON.stringify({ version: '4.13.0', entrypoint: join(root, 'law/build/index.js') });
  const taxText = JSON.stringify({ ...installed.taxlaw, python: join(root, 'python'), cwd: root });
  await writeFile(lawFile, lawText); await writeFile(taxFile, taxText);
  const canonical = { ...installed,
    taxlaw: { ...installed.taxlaw, repository: 'zisu17/korean-taxlaw-mcp' } };
  await writeFile(pinFile, JSON.stringify(canonical.taxlaw));
  assert.deepEqual(await readInstalled(root, lawFile, taxFile), canonical);
  await writeFile(pinFile, JSON.stringify({ ...installed.taxlaw, repository: 'hyunae52/korean-taxlaw-mcp' }));
  assert.deepEqual((await readInstalled(root, lawFile, taxFile)).taxlaw.repository, 'hyunae52/korean-taxlaw-mcp');
  const state = join(root, 'state');
  await saveReport(state, await check(requests()));
  await saveReport(state, await check(requests({ failure: () => true })));
  assert.equal(JSON.parse(await readFile(join(state, 'latest.json'), 'utf8')).status, 'partial');
  assert.equal(await readFile(lawFile, 'utf8'), lawText);
  assert.equal(await readFile(taxFile, 'utf8'), taxText);
  await writeFile(pinFile, JSON.stringify({ ...installed.taxlaw, repository: 'untrusted/example', commit: 'f'.repeat(40) }));
  await assert.rejects(readInstalled(root, lawFile, taxFile), /INSTALLED_MANIFEST_INVALID/);
});
