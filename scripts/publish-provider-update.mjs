// Trusted publication job: never imports or executes the candidate's code.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { updateFiles, stableVersion, compareVersion, json, parserPin, resolveParserCommit, verifyOfficialTaxPin } from './prepare-provider-update.mjs';
import { taxlawRepository } from './check-upstreams.mjs';
const repository = 'hyunae52/legal_harness';
export async function dispatchReviewedDeployment(api, head, {sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)), now=Date.now, budgetMs=19*60*1000}={}) {
  assert.match(head,/^[a-f0-9]{40}$/);
  const path='actions/workflows/review.yml/runs?event=workflow_dispatch&head_sha='+head+'&per_page=30';
  const before=new Set((await api(path)).workflow_runs.map(run=>run.id));
  await api('actions/workflows/review.yml/dispatches','POST',{ref:'main'});
  const deadline=now()+budgetMs;
  while(now()<deadline) {
    const runs=(await api(path)).workflow_runs.filter(run=>!before.has(run.id) && run.head_sha===head
      && run.head_branch==='main' && run.event==='workflow_dispatch' && run.path==='.github/workflows/review.yml');
    const source=runs.sort((a,b)=>b.id-a.id)[0];
    if(source?.status==='completed') {
      assert.equal(source.conclusion,'success','MAIN_REVIEW_FAILED');
      assert.equal((await api('git/ref/heads/main')).object.sha,head,'MAIN_MOVED_BEFORE_DEPLOY');
      // Token-triggered Review did not emit a downstream workflow_run in live
      // verification. Explicit dispatch also binds the exact successful attempt.
      await api('actions/workflows/deploy.yml/dispatches','POST',{ref:'main',inputs:{review_run_id:String(source.id),review_attempt:String(source.run_attempt)}});
      return {review_run_id:source.id,review_attempt:source.run_attempt,deploy_dispatched:true};
    }
    await sleep(15000);
  }
  throw Error('MAIN_REVIEW_TIMEOUT');
}
export function validateBundle(bundle, original) {
  assert.equal(bundle.schema_version, 2); assert.match(bundle.base, /^[a-f0-9]{40}$/);
  const entries = Object.entries(bundle.files); assert.ok(entries.length > 0 && entries.length <= updateFiles.length);
  assert.ok(entries.every(([name, text]) => updateFiles.includes(name) && typeof text === 'string'));
  const get = name => JSON.parse(bundle.files[name] ?? original[name]);
  const oldPkg = JSON.parse(original['package.json']), pkg = get('package.json');
  const expected = structuredClone(oldPkg);
  for (const [name, version] of [['korean-law-mcp', bundle.law], ['kordoc', bundle.kordoc], ['zod', bundle.zod]]) {
    assert.ok(stableVersion.test(version));
    assert.ok(compareVersion(version, oldPkg.dependencies[name]) >= 0, 'DEPENDENCY_DOWNGRADE');
    expected.dependencies[name] = version;
  }
  assert.deepEqual(pkg, expected, 'ONLY_PROVIDER_PACKAGE_VERSIONS_MAY_CHANGE');
  assert.equal(get('package-lock.json').lockfileVersion, 3);
  assert.deepEqual(get('package-lock.json'), get('npm-shrinkwrap.json'), 'LOCKFILES_DIFFER');
  const lock = get('npm-shrinkwrap.json');
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
  for (const [name, version] of [['korean-law-mcp', bundle.law], ['kordoc', bundle.kordoc], ['zod', bundle.zod]])
    assert.equal(lock.packages['node_modules/' + name]?.version, version, 'DEPENDENCY_LOCK_DRIFT');
  const parser = get('upstreams/document-parser.json'), oldParser = JSON.parse(original['upstreams/document-parser.json']);
  assert.equal(parser.repository, 'chrisryugj/kordoc'); assert.equal(parser.package, 'kordoc');
  assert.equal(parser.license, 'MIT'); assert.equal(parser.version, bundle.kordoc);
  assert.match(parser.commit, /^[a-f0-9]{40}$/);
  assert.equal(parser.integrity, lock.packages['node_modules/kordoc'].integrity, 'PARSER_INTEGRITY_DRIFT');
  assert.deepEqual(parser, { ...oldParser, version: bundle.kordoc, commit: parser.commit, integrity: parser.integrity }, 'ONLY_PARSER_IDENTITY_MAY_CHANGE');
  if (parser.version === oldParser.version) assert.deepEqual(parser, oldParser, 'PARSER_VERSION_REUSED');
  const range = lock.packages['node_modules/kordoc'].dependencies?.zod;
  assert.ok(typeof range === 'string' && semver.validRange(range) && semver.satisfies(bundle.zod, range), 'ZOD_INCOMPATIBLE_WITH_KORDOC');
  for (const [name, item] of Object.entries(lock.packages)) {
    if (!name) continue;
    assert.ok(name.startsWith('node_modules/') && !name.split('/').includes('..'));
    assert.match(item.resolved ?? '', /^https:\/\/registry\.npmjs\.org\/[A-Za-z0-9_@./%+\-]+$/);
    assert.match(item.integrity ?? '', /^sha512-[A-Za-z0-9+/]+=*$/);
    assert.ok(!item.link, 'LINK_DEPENDENCY_FORBIDDEN');
  }
  const pin = get('upstreams/korean-taxlaw-mcp.json'), oldPin = JSON.parse(original['upstreams/korean-taxlaw-mcp.json']);
  assert.deepEqual(pin, bundle.tax); assert.equal(pin.repository, taxlawRepository);
  assert.equal(pin.license, 'MIT'); assert.ok(stableVersion.test(pin.version));
  assert.match(pin.commit, /^[a-f0-9]{40}$/); assert.match(pin.archive_sha256, /^[a-f0-9]{64}$/);
  assert.equal(pin.archive_url, `https://codeload.github.com/${pin.repository}/zip/${pin.commit}`);
  assert.ok(compareVersion(pin.version, oldPin.version) >= 0);
  if (pin.version === oldPin.version) assert.deepEqual(pin, oldPin, 'RELEASE_VERSION_REUSED');
  const schema = get('upstreams/korean-taxlaw-mcp.tools.json'), oldSchema = JSON.parse(original['upstreams/korean-taxlaw-mcp.tools.json']);
  assert.ok(Array.isArray(schema) && schema.length < 100);
  assert.equal(new Set(schema.map(t => t.name)).size, schema.length);
  for (const tool of oldSchema) assert.ok(schema.some(t => t.name === tool.name), 'TOOL_REMOVED');
  assert.equal(bundle.changed, true); return entries;
}
export async function verifyRegistryPins(bundle, original, request = json) {
  const get = name => JSON.parse(bundle.files[name] ?? original[name]);
  const lock = get('npm-shrinkwrap.json'), parser = get('upstreams/document-parser.json');
  const metadata = await request('https://registry.npmjs.org/kordoc/' + bundle.kordoc);
  assert.deepEqual(parserPin(metadata, parser, await resolveParserCommit(metadata, request)), parser, 'PARSER_REGISTRY_MISMATCH');
  assert.equal(lock.packages['node_modules/kordoc'].dependencies.zod, metadata.dependencies.zod, 'ZOD_RANGE_REGISTRY_MISMATCH');
  assert.ok(semver.satisfies(bundle.zod, metadata.dependencies.zod), 'ZOD_INCOMPATIBLE_WITH_KORDOC');
  const zod = await request('https://registry.npmjs.org/zod/' + bundle.zod);
  assert.equal(zod.name, 'zod'); assert.equal(zod.version, bundle.zod);
  assert.equal(zod.dist?.integrity, lock.packages['node_modules/zod'].integrity, 'ZOD_REGISTRY_MISMATCH');
}
async function main() {
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, { method,
      headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30000) });
    assert.ok(response.ok, `GITHUB_${response.status}`); return response.status === 204 ? null : response.json();
  };
  const base = process.env.TESTED_BASE; assert.match(base, /^[a-f0-9]{40}$/);
  assert.equal((await api('git/ref/heads/main')).object.sha, base, 'MAIN_MOVED_RETRY_NEXT_RUN');
  const text = await readFile(process.argv[2], 'utf8'); assert.ok(Buffer.byteLength(text) < 2 * 1024 * 1024);
  const bundle = JSON.parse(text); assert.equal(bundle.base, base);
  let reviewedHead=base;
  if (bundle.changed) {
    const original = Object.fromEntries(await Promise.all(updateFiles.map(async name => [name, await readFile(name, 'utf8')])));
    const entries = validateBundle(bundle, original);
    await verifyRegistryPins(bundle, original);
    if (bundle.tax.version !== JSON.parse(original['upstreams/korean-taxlaw-mcp.json']).version) {
      await verifyOfficialTaxPin(bundle.tax);
    }
    const tree = [];
    for (const [path, content] of entries) tree.push({ path, mode: '100644', type: 'blob', sha: (await api('git/blobs', 'POST', { content, encoding: 'utf-8' })).sha });
    const parent = await api('git/commits/' + base);
    const nextTree = await api('git/trees', 'POST', { base_tree: parent.tree.sha, tree });
    const versions = `law ${bundle.law}, tax ${bundle.tax.version}, kordoc ${bundle.kordoc}, Zod ${bundle.zod}`;
    const commit = await api('git/commits', 'POST', { message: `chore: update MCP providers (${versions})`, tree: nextTree.sha, parents: [base] });
    const branch = `automation/providers-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
    await api('git/refs', 'POST', { ref: 'refs/heads/' + branch, sha: commit.sha });
    await api('pulls', 'POST', { base: 'main', head: branch, title: `chore: update MCP providers (${versions})`,
      body: `Automated provider-only update. Full review, package smoke and runtime audit passed on these exact file contents.\n\nValidation: https://github.com/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}\n\nProduction retrieval checks run before activation; a failure retains/restores the previous service.` });
    // Atomic non-force FF: concurrent main changes cannot be silently overwritten.
    await api('git/refs/heads/main', 'PATCH', { sha: commit.sha, force: false });
    reviewedHead=commit.sha;
    console.log(JSON.stringify({ published: commit.sha, law: bundle.law, tax: bundle.tax.version, kordoc: bundle.kordoc, zod: bundle.zod }));
  }
  // GITHUB_TOKEN pushes don't trigger Review. Also retry a previous failed deployment.
  console.log(JSON.stringify(await dispatchReviewedDeployment(api,reviewedHead)));
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
