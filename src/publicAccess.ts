import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';
import { ServiceError, type Actor } from './contracts.js';

/** Normalize IPv4-mapped IPv6 to IPv4 and aggregate IPv6 peers to their /64 network prefix. */
export function normalizePeerAddress(raw: string): string {
  const peer = raw.toLowerCase();
  if (peer.startsWith('::ffff:') && isIP(peer.slice(7)) === 4) return peer.slice(7);
  if (isIP(peer) !== 6) return peer;
  // Handle IPv4-embedded IPv6 suffix (e.g. ::192.0.2.1) by converting trailing IPv4 into two 16-bit groups.
  let expanded = peer;
  const lastColon = expanded.lastIndexOf(':');
  const tail = expanded.slice(lastColon + 1);
  if (tail.includes('.') && isIP(tail) === 4) {
    const octets = tail.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    expanded = expanded.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const [leftRaw, rightRaw] = expanded.split('::');
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
  const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
  const fill = rightRaw !== undefined ? Math.max(0, 8 - left.length - right.length) : 0;
  const groups = [...left, ...Array<string>(fill).fill('0'), ...right].slice(0, 8)
    .map(g => g.padStart(4, '0'));
  return groups.slice(0, 4).join(':') + '/64';
}

export const publicSessionSchema = { type: 'string', maxLength: 200,
  description: 'Session from start_legal_research.' };
export const actorBudgetKey = (actor: Actor) => actor.kind + ':' + (actor.rateLimitId ?? actor.id);
// Capabilities remain private even when concatenated with letters or other text.
export const publicSessionPattern = /v1\.\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}/;
/** Catch accidental inclusion in evidence, provider queries or public proposal text. */
export function assertNoPublicSession(value: unknown) {
  const text = JSON.stringify(value) ?? '';
  if (publicSessionPattern.test(text) || /"client_session"\s*:/.test(text)) throw new ServiceError(422, 'PRIVATE_SESSION_IN_CONTENT');
}

/** Public lookup is credential-free. State ownership uses an automatically issued capability. */
export class PublicAccess {
  readonly enabled: boolean;
  private readonly secret: string;
  private readonly trustCloudflare: boolean;
  constructor(env: NodeJS.ProcessEnv, private now: () => number = Date.now) {
    if (env.TAXLAB_PUBLIC_ACCESS !== undefined && !['0', '1'].includes(env.TAXLAB_PUBLIC_ACCESS)) throw Error('Invalid public access setting');
    this.enabled = env.TAXLAB_PUBLIC_ACCESS === '1';
    this.secret = env.TAXLAB_PUBLIC_SESSION_SECRET ?? '';
    this.trustCloudflare = env.TAXLAB_TRUST_CLOUDFLARE === '1';
    if (this.enabled && this.secret.trim().length < 32) throw Error('Public access requires a persisted session signing secret');
    if (env.TAXLAB_TRUST_CLOUDFLARE !== undefined && !['0', '1'].includes(env.TAXLAB_TRUST_CLOUDFLARE)) throw Error('Invalid proxy trust setting');
  }
  private mac(value: string) { return createHmac('sha256', this.secret).update(value).digest('hex'); }
  private issue(nonce: string) {
    const value = 'v1.' + (this.now() + 48 * 3600_000) + '.' + nonce;
    return value + '.' + this.mac('session:' + value);
  }
  private extractPeer(req: Request): string {
    let peer = req.socket.remoteAddress ?? '';
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer);
    const forwarded = req.get('cf-connecting-ip');
    if (this.trustCloudflare && loopback && forwarded) {
      if (!isIP(forwarded)) throw new ServiceError(400, 'INVALID_CLIENT_ADDRESS');
      peer = forwarded;
    }
    if (!isIP(peer)) throw new ServiceError(503, 'CLIENT_ADDRESS_UNAVAILABLE');
    return normalizePeerAddress(peer);
  }
  private peerDigest(peer: string) {
    return this.secret ? this.mac('rate:' + peer) : createHash('sha256').update('rate:' + peer).digest('hex');
  }
  /** Peer rate-limit identity usable before credentialed authentication or error accounting. */
  peerActor(req: Request): Actor {
    const rateLimitId = 'peer:' + this.peerDigest(this.extractPeer(req));
    return { kind: 'anonymous', id: rateLimitId, rateLimitId };
  }
  anonymous(req: Request): Actor {
    if (!this.enabled) throw new ServiceError(401, 'UNAUTHORIZED');
    const rateLimitId = 'peer:' + this.mac('rate:' + this.extractPeer(req));
    return { kind: 'anonymous', id: rateLimitId, rateLimitId };
  }
  scope(actor: Actor, raw: unknown, allowCreate = false) {
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const { client_session, ...args } = input;
    if (actor.kind !== 'anonymous') {
      if (client_session !== undefined) throw new ServiceError(400, 'PUBLIC_SESSION_WITH_AUTH');
      return { actor, input: raw, token: undefined };
    }
    if (!this.enabled) throw new ServiceError(401, 'UNAUTHORIZED');
    let token: string;
    if (client_session === undefined && allowCreate) {
      token = this.issue(randomBytes(32).toString('hex'));
    } else {
      if (typeof client_session !== 'string' || client_session.length > 200) throw new ServiceError(401, 'PUBLIC_SESSION_REQUIRED');
      token = client_session;
    }
    const match = /^(v1\.(\d{13})\.([a-f0-9]{64}))\.([a-f0-9]{64})$/.exec(token);
    if (!match || !timingSafeEqual(Buffer.from(this.mac('session:' + match[1]), 'hex'), Buffer.from(match[4], 'hex'))
      || Number(match[2]) <= this.now() || Number(match[2]) > this.now() + 48 * 3600_000) throw new ServiceError(401, 'PUBLIC_SESSION_INVALID');
    // Starting another operation must leave enough time for its full proposal lifetime.
    // Reissue the same identity; the prior token stays valid until its own expiry.
    if (allowCreate && client_session !== undefined) token = this.issue(match[3]);
    return { actor: { ...actor, id: 'anon-session:' + match[3] }, input: args, token };
  }
  result<T extends Record<string, unknown>>(value: T, token?: string): T & { client_session?: string } {
    if (!token) return value;
    // Clients may truncate large research bodies. Keep the private continuation
    // handle in their response prefix without accepting a payload-supplied value.
    const result = { client_session: token, ...value };
    result.client_session = token;
    return result;
  }
}
