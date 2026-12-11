import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveParserCommit, parserPin, documentCandidates, updateFiles } from '../scripts/prepare-provider-update.mjs';
import { verifyRegistryPins } from '../scripts/publish-provider-update.mjs';

const base = 'https://api.github.com/repos/chrisryugj/kordoc';
const registryRepository = 'git+https://github.com/chrisryugj/kordoc.git';
const metadataFor = (version, integrity = 'sha512-YWJjZA==') => ({ name: 'kordoc', version,
  repository: { url: registryRepository }, license: 'MIT', dependencies: { zod: '^4.6.7' }, dist: { integrity } });
function officialRelease(metadata, commit, { annotated = false, mutate = value => value } = {}) {
  const calls = [];
  const tagSha = 'd'.repeat(40);
  const name = 'v' + metadata.version;
  const source = { name: 'kordoc', version: metadata.version, license: 'MIT',
    repository: { url: 'https://github.com/chrisryugj/kordoc.git' }, dependencies: metadata.dependencies };
  const ref = { ref: 'refs/tags/' + name, object: { type: annotated ? 'tag' : 'commit',
    sha: annotated ? tagSha : commit, url: 'https://untrusted.example/never-follow' } };
  const tag = { sha: tagSha, tag: name, object: { type: 'commit', sha: commit } };
  const request = async url => {
    calls.push(url);
    if (url === `${base}/git/ref/tags/${name}`) return mutate(structuredClone(ref), 'ref');
    if (annotated && url === `${base}/git/tags/${tagSha}`) return mutate(structuredClone(tag), 'tag');
    if (url === `${base}/contents/package.json?ref=${commit}`) {
      const content = Buffer.from(JSON.stringify(mutate(structuredClone(source), 'source'))).toString('base64');
      return mutate({ type: 'file', path: 'package.json', encoding: 'base64', content }, 'file');
    }
    assert.fail('Unexpected metadata request: ' + url);
  };
  return { request, calls };
}

test('valid npm gitHead uses the existing path; malformed published metadata never falls back', async () => {
  const request = async () => assert.fail('unexpected fallback');
  const metadata = { ...metadataFor('4.25.81'), gitHead: 'a'.repeat(40) };
  assert.equal(await resolveParserCommit(metadata, request), metadata.gitHead);
  await assert.rejects(resolveParserCommit({ ...metadata, gitHead: 'not-a-commit' }, request), /INVALID_PARSER_COMMIT/);
  await assert.rejects(resolveParserCommit({ ...metadata, repository: { url: 'https://untrusted.example/' } }, request));
  await assert.rejects(resolveParserCommit({ ...metadata, dist: { integrity: 'sha1-untrusted' } }, request));
});

// These exact releases omitted gitHead in npm and blocked the December 10/11 jobs.
for (const [version, commit] of [['4.25.71', '91ca96c5ee35a5e5655575680da53e977000dde2'],
  ['4.25.76', '363cdc1c2ac5ecd0c333a22e48a64549275003cb']]) {
  for (const annotated of [false, true]) test(`missing gitHead in ${version} resolves an ${annotated ? 'annotated' : 'ordinary'} official tag`, async () => {
    const metadata = metadataFor(version), { request, calls } = officialRelease(metadata, commit, { annotated });
    const resolved = await resolveParserCommit(metadata, request);
    const current = { package: 'kordoc', repository: 'chrisryugj/kordoc', license: 'MIT',
      version: '4.25.59', commit: 'a'.repeat(40), integrity: 'sha512-YWJjZA==' };
    const pkg = { dependencies: { kordoc: current.version, zod: '4.6.7' } };
    const next = documentCandidates(metadata, pkg, current, ['4.6.7', '5.0.0'], resolved);
    assert.equal(next.changed, true); assert.equal(next.kordoc, version);
    assert.equal(next.parser.commit, commit); assert.equal(next.parser.integrity, metadata.dist.integrity);
    assert.equal(next.zod, '4.6.7'); assert.equal(metadata.gitHead, undefined);
    assert.equal(calls.length, annotated ? 3 : 2);
    assert.equal(calls.at(-1), `${base}/contents/package.json?ref=${commit}`);
    assert.deepEqual(parserPin(metadata, next.parser, resolved), next.parser);
  });
}

test('tag and immutable source identity mismatches stop the update', async () => {
  const metadata = metadataFor('4.25.71'), commit = 'b'.repeat(40);
  const cases = [
    ['ref', value => ({ ...value, ref: 'refs/tags/v4.25.72' }), /PARSER_TAG_MISMATCH/],
    ['ref', value => ({ ...value, object: { type: 'tree', sha: commit } }), /INVALID_PARSER_TAG/],
    ['ref', value => ({ ...value, object: { type: 'commit', sha: 'bad' } }), /INVALID_PARSER_TAG/],
    ['tag', value => ({ ...value, sha: commit }), /INVALID_PARSER_TAG/],
    ['tag', value => ({ ...value, tag: 'v4.25.72' }), /PARSER_TAG_MISMATCH/],
    ['source', value => ({ ...value, name: 'another-package' }), /PARSER_TAG_PACKAGE_MISMATCH/],
    ['source', value => ({ ...value, version: '4.25.72' }), /PARSER_TAG_VERSION_MISMATCH/],
    ['source', value => ({ ...value, repository: { url: 'https://untrusted.example/' } }), /PARSER_TAG_REPOSITORY_MISMATCH/],
    ['source', value => ({ ...value, license: 'UNLICENSED' }), /PARSER_TAG_LICENSE_MISMATCH/],
    ['source', value => ({ ...value, dependencies: { zod: '^5.0.0' } }), /PARSER_TAG_ZOD_MISMATCH/],
    ['file', value => ({ ...value, encoding: 'utf-8' }), /INVALID_PARSER_PACKAGE/],
    ['file', value => ({ ...value, type: 'symlink' }), /INVALID_PARSER_PACKAGE/],
    ['file', value => ({ ...value, path: 'another.json' }), /INVALID_PARSER_PACKAGE/],
    ['file', value => ({ ...value, content: 'a'.repeat(128 * 1024) }), /INVALID_PARSER_PACKAGE/],
  ];
  for (const [kind, change, error] of cases) {
    const { request } = officialRelease(metadata, commit, { annotated: kind === 'tag',
      mutate: (value, stage) => stage === kind ? change(value) : value });
    await assert.rejects(resolveParserCommit(metadata, request), error);
  }
});

test('a missing tag cannot fall back to repository HEAD or the installed commit', async () => {
  const metadata = metadataFor('4.25.71'), calls = [];
  await assert.rejects(resolveParserCommit(metadata, async url => {
    calls.push(url); throw Error('METADATA_UNAVAILABLE: HTTP 404');
  }), /METADATA_UNAVAILABLE: HTTP 404/);
  assert.deepEqual(calls, [`${base}/git/ref/tags/v${metadata.version}`]);
});

test('publication independently rechecks a tag-based pin and rejects a tag moved after preparation', async () => {
  const original = Object.fromEntries(await Promise.all(updateFiles.map(async name => [name, await readFile(name, 'utf8')])));
  const pin = JSON.parse(original['upstreams/document-parser.json']);
  const pkg = JSON.parse(original['package.json']), lock = JSON.parse(original['npm-shrinkwrap.json']);
  const metadata = metadataFor(pin.version, pin.integrity);
  metadata.dependencies.zod = lock.packages['node_modules/kordoc'].dependencies.zod;
  const bundle = { kordoc: pin.version, zod: pkg.dependencies.zod, files: {} };
  const requestFor = commit => {
    const release = officialRelease(metadata, commit);
    return async url => {
      if (url === `https://registry.npmjs.org/kordoc/${pin.version}`) return metadata;
      if (url === `https://registry.npmjs.org/zod/${bundle.zod}`)
        return { name: 'zod', version: bundle.zod, dist: { integrity: lock.packages['node_modules/zod'].integrity } };
      return release.request(url);
    };
  };
  await verifyRegistryPins(bundle, original, requestFor(pin.commit));
  await assert.rejects(verifyRegistryPins(bundle, original, requestFor('c'.repeat(40))), /PARSER_VERSION_REUSED/);
});
