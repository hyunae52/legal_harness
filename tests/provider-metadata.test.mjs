import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { json, npm } from '../scripts/prepare-provider-update.mjs';

const releaseUrl = 'https://api.github.com/repos/zisu17/korean-taxlaw-mcp/releases/latest';

test('metadata authenticates only the approved GitHub repositories, never npm', async () => {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, ...options });
    return new Response('{"version":"1.0.0"}', { status: 200 });
  };
  assert.deepEqual(await json(releaseUrl, { request, token: 'test-credential' }), { version: '1.0.0' });
  await json('https://registry.npmjs.org/kordoc/latest', { request, token: 'test-credential' });
  await json(releaseUrl, { request, token: '' });
  await json('https://api.github.com/repos/chrisryugj/kordoc/git/ref/tags/v4.25.71', { request, token: 'test-credential' });
  assert.equal(calls[0].headers.Authorization, 'Bearer test-credential');
  assert.equal(calls[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(calls[1].headers.Authorization, undefined);
  assert.equal(calls[2].headers.Authorization, undefined);
  assert.equal(calls[3].headers.Authorization, 'Bearer test-credential');
  assert.ok(calls.every(call => call.redirect === 'error' && call.signal instanceof AbortSignal));
});

test('metadata rejects lookalike hosts, URL credentials and unrelated GitHub paths before requesting', async () => {
  for (const url of [releaseUrl.replace('api.github.com', 'api.github.com.example.test'),
    releaseUrl.replace('https:', 'http:'), releaseUrl.replace('api.github.com', 'api.github.com:444'),
    releaseUrl.replace('https://', 'https://user:password@'),
    releaseUrl.replace('zisu17/korean-taxlaw-mcp/', 'hyunae52/korean-taxlaw-mcp/'),
    releaseUrl.replace('zisu17/korean-taxlaw-mcp/', 'chrisryugj/kordoc-other/')]) {
    await assert.rejects(json(url, { token: 'test-credential',
      request: async () => assert.fail('rejected URL was requested') }), /METADATA_SOURCE_REJECTED/);
  }
});

test('metadata retries transient failures with bounded delay and preserves authentication', async () => {
  const delays = [], responses = [
    new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '3600' } }),
    new Response('', { status: 503 }), new Response('{"ok":true}', { status: 200 })
  ];
  let calls = 0;
  assert.deepEqual(await json(releaseUrl, { token: 'test-credential', sleep: async ms => delays.push(ms),
    request: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer test-credential');
      return responses[calls++];
    } }), { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [30000, 2000]);
});

test('metadata reports status without response contents or query credentials and never follows redirects', async () => {
  for (const status of [302, 401, 403, 404]) {
    let calls = 0;
    await assert.rejects(json(releaseUrl + '?private=query-value', { token: 'test-credential',
      sleep: async () => assert.fail('permanent failure was retried'),
      request: async (url, options) => {
        calls++;
        assert.equal(options.redirect, 'error');
        return new Response('private-response-body', { status, headers: { location: 'https://example.test/' } });
      } }), error => error.message === `METADATA_UNAVAILABLE: HTTP ${status} ${releaseUrl}`);
    assert.equal(calls, 1);
  }
});

test('persistent rate limits stop after three attempts', async () => {
  let calls = 0, waits = 0;
  await assert.rejects(json(releaseUrl, { token: '', sleep: async () => { waits++; },
    request: async () => { calls++; return new Response('', { status: 429 }); } }), /HTTP 429 .* RATE_LIMITED$/);
  assert.equal(calls, 3); assert.equal(waits, 2);
});

test('metadata does not retry invalid or oversized successful responses', async () => {
  const sleep = async () => assert.fail('invalid metadata was retried');
  await assert.rejects(json(releaseUrl, { token: '', sleep,
    request: async () => new Response('not json') }), SyntaxError);
  await assert.rejects(json(releaseUrl, { token: '', sleep,
    request: async () => new Response(' '.repeat(1024 * 1024)) }), /METADATA_TOO_LARGE/);
});

test('npm subprocesses receive normal environment but no GitHub credentials', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'provider-npm-env-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = join(cwd, 'inspect-env.cjs');
  await writeFile(cli, 'console.log(JSON.stringify({gh:process.env.GH_TOKEN, github:process.env.GITHUB_TOKEN, control:process.env.PROVIDER_TEST_CONTROL}));');
  const previous = process.env.npm_execpath;
  t.after(() => { if (previous === undefined) delete process.env.npm_execpath; else process.env.npm_execpath = previous; });
  process.env.npm_execpath = cli;
  const output = npm([], { cwd, env: { GH_TOKEN: 'test-one', GITHUB_TOKEN: 'test-two', PROVIDER_TEST_CONTROL: 'kept' } });
  assert.deepEqual(JSON.parse(output), { control: 'kept' });
});

test('workflow provides read-only authentication only to the metadata preparation step', async () => {
  const yaml = await import('js-yaml');
  const workflow = yaml.load(await readFile('.github/workflows/provider-update.yml', 'utf8'));
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const validation = workflow.jobs.validate;
  assert.equal(validation.env, undefined);
  const credentialSteps = validation.steps.filter(step => step.env?.GH_TOKEN || step.env?.GITHUB_TOKEN);
  assert.equal(credentialSteps.length, 1);
  assert.equal(credentialSteps[0].id, 'prepare');
  assert.equal(credentialSteps[0].env.GH_TOKEN, '${{ github.token }}');
});

test('tax changes must pass the installed provider search contract before publication', async () => {
  const yaml = await import('js-yaml');
  const workflow = yaml.load(await readFile('.github/workflows/provider-update.yml', 'utf8'));
  const steps = workflow.jobs.validate.steps;
  const install = steps.findIndex(step => step.name === 'Install and snapshot changed tax provider');
  const search = steps.findIndex(step => step.run === 'npm run review:search');
  const bundle = steps.findIndex(step => step.name === 'Export restricted candidate contents');
  assert.ok(install >= 0 && install < search && search < bundle);
  assert.equal(steps[search].if, "steps.prepare.outputs.tax_changed == 'true'");
});
