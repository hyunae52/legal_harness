import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { taxLawOptionsFromEnv } from '../../dist/taxLawClient.js';

const run = promisify(execFile);
const manifest = JSON.parse(readFileSync(new URL('../../.runtime/taxlaw/active.json', import.meta.url), 'utf8'));
const fixture = fileURLToPath(new URL('../fixtures/taxlaw-http-timeout.py', import.meta.url));
const adapter = fileURLToPath(new URL('../../scripts/taxlaw-search-adapter.py', import.meta.url));

for (const [timeout, retries, outcome, attempts] of [[100, 0, 'TIMEOUT', 1], [100, 1, 'TIMEOUT', 2], [1000, 0, 'ok', 1]]) {
  test(`real provider slow response: timeout ${timeout}ms, retries ${retries} yields ${outcome} after ${attempts} attempts`, async () => {
    const options = taxLawOptionsFromEnv({ TAXLAW_HTTP_TIMEOUT_MS: String(timeout), TAXLAW_HTTP_RETRIES: String(retries) });
    const { stdout } = await run(manifest.python, ['-I', '-X', 'utf8', fixture, adapter, String(timeout), String(retries)], {
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...options.server.env },
      timeout: 30000, windowsHide: true,
    });
    assert.deepEqual(JSON.parse(stdout), { outcome, attempts });
  });
}
