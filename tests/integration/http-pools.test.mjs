import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { taxLawOptionsFromEnv } from '../../dist/taxLawClient.js';

const run = promisify(execFile);
const manifest = JSON.parse(readFileSync(new URL('../../.runtime/taxlaw/active.json', import.meta.url), 'utf8'));
const fixture = fileURLToPath(new URL('../fixtures/taxlaw-http-pools.py', import.meta.url));
const adapter = fileURLToPath(new URL('../../scripts/taxlaw-search-adapter.py', import.meta.url));

for (const configured of [10, 4, 0]) {
  test(`real NTS/OLTA HTTP pools respect ${configured || 'unlimited'} connections and retain client policy`, async () => {
    const options = taxLawOptionsFromEnv(configured === 10 ? {} : {
      TAXLAW_HTTP_MAX_CONNECTIONS: String(configured), TAXLAW_HTTP_MAX_KEEPALIVE_CONNECTIONS: '100',
    });
    const { stdout } = await run(manifest.python, ['-I', '-X', 'utf8', fixture, adapter, String(configured)], {
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...options.server.env },
      timeout: 30000, windowsHide: true,
    });
    const results = JSON.parse(stdout);
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.responses, 24);
      assert.equal(result.reconnected, true);
      assert.ok(configured ? result.peak === configured : result.peak >= 20);
    }
  });
}

test('direct adapter startup rejects malformed HTTP pool configuration before any request', async () => {
  const options = taxLawOptionsFromEnv({});
  await assert.rejects(run(manifest.python, ['-I', '-X', 'utf8', fixture, adapter, '0'], {
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...options.server.env,
      TAXLAW_HTTP_MAX_CONNECTIONS: '' }, timeout: 30000, windowsHide: true,
  }), /Invalid HTTP pool limit/);
});
