import dotenv from 'dotenv';
import { createApp } from './app.js';
import { createKoreanLawClient } from './koreanLawClient.js';
import { configuredFailureService } from './failures.js';
import { freshSourceClient, SourceVerifier } from './sourceVerifier.js';
import { createLegalRetrievalClient } from './taxLawClient.js';
import { configuredUsage } from './usage.js';
import { OutcomeRecorder } from './outcomeStore.js';
import { outcomeEnabled } from './retrievalOutcome.js';
dotenv.config();
const usage = configuredUsage(process.env);
const outcomes = outcomeEnabled(process.env) && process.env.TAXLAB_USAGE_DB ? new OutcomeRecorder(process.env.TAXLAB_USAGE_DB + '.outcomes.sqlite') : undefined;
const record = outcomes?.record.bind(outcomes);
const runtime = createApp({
  law: createLegalRetrievalClient(createKoreanLawClient(), process.env, record),
  failures: configuredFailureService(process.env),
  sources: new SourceVerifier(() => freshSourceClient(createKoreanLawClient(), usage, record)),
  usage,
  outcomes,
});
const host = process.env.HOST || '127.0.0.1';
if (!['127.0.0.1', '::1'].includes(host)) throw new Error('Use a local HTTPS tunnel; HOST must be loopback.');
const server = runtime.app.listen(Number(process.env.PORT || 3000), host, () => console.error('Legal Harness listening on loopback.'));
server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await runtime.drain();
    await runtime.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    usage?.close();
    outcomes?.close();
  } catch {
    // Keep ingress closed; do not interrupt in-flight work during drain timeout.
    // The operator must investigate a drain timeout instead of declaring readiness.
    console.error('Legal Harness drain did not complete; ingress remains closed.');
    closing = false;
  }
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
