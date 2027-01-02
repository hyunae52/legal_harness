import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { ServiceError, type Actor } from './contracts.js';
import { actorBudgetKey } from './publicAccess.js';

const defaults = { requestRpm: 600, actorRequestRpm: 180, lookupRpm: 120, actorLookupRpm: 60,
  // A 60s provider deadline must settle and deliver its error/fallback before HTTP closes.
  maxActors: 1024, responseMs: 75_000, responseBytes: 4_194_304 };
export interface ResourceOptions { now?: () => number; limits?: Partial<typeof defaults> }
export function positiveLimit(value: unknown, fallback: number): number {
  const parsed = value === undefined ? fallback : typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 100_000_000) throw Error('Invalid service limit');
  return parsed;
}
// Only an explicit zero disables a lookup rate; empty/malformed settings remain errors.
function lookupRateLimit(value: unknown, fallback: number): number {
  return value === 0 || value === '0' ? 0 : positiveLimit(value, fallback);
}
function positiveByteLimit(value: unknown, fallback: number): number {
  const parsed = value === undefined ? fallback : typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 8 * 1024 ** 3) throw Error('Invalid byte limit');
  return parsed;
}
function pressureRatioLimit(value: unknown, fallback = 0.85): number {
  const parsed = value === undefined ? fallback : typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 0.99) throw Error('Invalid memory pressure ratio');
  return parsed;
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const cgroupUnbounded = 2 ** 50;
const tryReadTrimmed = (path: string): string | null => {
  try { return readFileSync(path, 'utf8').trim(); } catch { return null; }
};

type MemoryReader = (path: string) => string | null;
function memoryGroups(readText: MemoryReader) {
  const groups: { limit: number | null; usagePath: string; present: boolean }[] = [];
  if (process.platform !== 'linux' && readText === tryReadTrimmed) return groups;
  const add = (limitPath: string, usagePath: string) => {
    const raw = readText(limitPath);
    const value = Number(raw);
    const limit = Number.isSafeInteger(value) && value > 0 && value < cgroupUnbounded ? value : null;
    groups.push({ limit, usagePath, present: raw !== null });
  };
  const v2 = (dir: string) => add(dir + '/memory.max', dir + '/memory.current');
  const proc = readText('/proc/self/cgroup');
  const rel = proc?.split(/\r?\n/).map(line => /^0::\/(.*)$/.exec(line.trim())?.[1]).find(p => p !== undefined);
  if (rel) {
    const parts = rel.split('/');
    if (parts.every(seg => seg && seg !== '.' && seg !== '..')) {
      for (let i = parts.length; i > 0; i--) v2('/sys/fs/cgroup/' + parts.slice(0, i).join('/'));
    }
  }
  v2('/sys/fs/cgroup');
  add('/sys/fs/cgroup/memory/memory.limit_in_bytes', '/sys/fs/cgroup/memory/memory.usage_in_bytes');
  return groups;
}

/** Detect effective memory ceiling: tightest Linux cgroup limit when bounded, else host total RAM. */
export function detectMemoryLimitBytes(readText: (path: string) => string | null = tryReadTrimmed, hostTotal: () => number = totalmem): number {
  const total = Math.max(64 * MiB, hostTotal());
  return memoryGroups(readText).reduce((min, g) => Math.min(min, g.limit ?? total), total);
}

// Sibling services count towards the parent but not the unit. Compare usage
// with the limit at the same level, then report the most pressured pair.
function memorySample(readText: MemoryReader, hostLimit: number, rss: () => number, explicitLimit?: number) {
  let peak: { limit: number; usage: number } | undefined;
  let unboundedUsage: number | undefined;
  const groups = memoryGroups(readText);
  let localScopeSeen = false;
  const consider = (limit: number, usage: number) => {
    if (!peak || usage / limit > peak.usage / peak.limit) peak = { limit, usage };
  };
  for (const { limit, usagePath, present } of groups) {
    const raw = readText(usagePath)?.trim();
    const usage = Number(raw);
    const readable = !!raw && Number.isSafeInteger(usage) && usage >= 0;
    // Apply the requested cap only to the closest detected scope.
    if (!localScopeSeen && (present || readable)) {
      localScopeSeen = true;
      if (explicitLimit !== undefined) consider(Math.min(hostLimit, explicitLimit), readable ? usage : rss());
    }
    if (!readable) continue;
    if (limit === null) unboundedUsage ??= usage;
    else consider(Math.min(limit, hostLimit), usage);
  }
  // Never substitute another group's usage for a missing bounded sample.
  if (peak) return peak;
  const fallbackLimit = groups.reduce((min, g) => Math.min(min, g.limit ?? hostLimit),
    Math.min(hostLimit, explicitLimit ?? hostLimit));
  return { limit: fallbackLimit, usage: groups.some(g => g.limit !== null) ? rss() : unboundedUsage ?? rss() };
}

/** Usage of the most pressured cgroup, or the nearest readable usage when unbounded. */
export function readMemoryUsageBytes(readText: MemoryReader = tryReadTrimmed, rss: () => number = () => process.memoryUsage.rss()): number {
  return memorySample(readText, Math.max(64 * MiB, totalmem()), rss).usage;
}

export type CapacityTier = 'small' | 'medium' | 'large';
export interface CapacityProfile {
  tier: CapacityTier;
  memoryLimitBytes: number;
  maxActive: number;
  maxTransports: number;
  maxSseSessions: number;
  maxTransportsPerActor: number;
  researchMaxSessions: number;
  researchMaxRetainedBytes: number;
  researchMaxTotalBytes: number;
}
export interface CapacityProfileOptions { memoryLimitBytes?: number }

/** Derive safe server concurrency/memory defaults once at startup from cgroup/host RAM when TAXLAB_AUTO_CAPACITY=1; explicit env overrides always win. */
export function computeCapacityProfile(env: NodeJS.ProcessEnv, options: CapacityProfileOptions = {}): CapacityProfile {
  if (env.TAXLAB_AUTO_CAPACITY !== undefined && !['0', '1'].includes(env.TAXLAB_AUTO_CAPACITY)) throw Error('Invalid auto capacity setting');
  const memoryLimitBytes = options.memoryLimitBytes ?? detectMemoryLimitBytes();
  const auto = env.TAXLAB_AUTO_CAPACITY === '1';
  const tier: CapacityTier = !auto || memoryLimitBytes < 1.5 * GiB ? 'small'
    : memoryLimitBytes < 4 * GiB ? 'medium' : 'large';
  const preset = tier === 'small'
    ? { maxActive: 3, maxTransports: 20, maxSseSessions: 40, maxTransportsPerActor: 5,
      researchMaxSessions: 50, researchMaxRetainedBytes: 12 * MiB, researchMaxTotalBytes: 24 * MiB }
    : tier === 'medium'
      ? { maxActive: 6, maxTransports: 40, maxSseSessions: 80, maxTransportsPerActor: 10,
        researchMaxSessions: 100, researchMaxRetainedBytes: 32 * MiB, researchMaxTotalBytes: 56 * MiB }
      : { maxActive: 10, maxTransports: 60, maxSseSessions: 120, maxTransportsPerActor: 15,
        researchMaxSessions: 200, researchMaxRetainedBytes: 64 * MiB, researchMaxTotalBytes: 104 * MiB };
  return {
    tier,
    memoryLimitBytes,
    maxActive: positiveLimit(env.TAXLAB_MAX_ACTIVE, preset.maxActive),
    maxTransports: positiveLimit(env.TAXLAB_MAX_TRANSPORTS, preset.maxTransports),
    maxSseSessions: positiveLimit(env.TAXLAB_MAX_SSE_SESSIONS, preset.maxSseSessions),
    maxTransportsPerActor: positiveLimit(env.TAXLAB_MAX_TRANSPORTS_PER_ACTOR, preset.maxTransportsPerActor),
    researchMaxSessions: positiveLimit(env.TAXLAB_RESEARCH_MAX_SESSIONS, preset.researchMaxSessions),
    researchMaxRetainedBytes: positiveByteLimit(env.TAXLAB_RESEARCH_MAX_RETAINED_BYTES, preset.researchMaxRetainedBytes),
    researchMaxTotalBytes: positiveByteLimit(env.TAXLAB_RESEARCH_MAX_TOTAL_BYTES, preset.researchMaxTotalBytes),
  };
}

export interface MemoryPressureOptions {
  env?: NodeJS.ProcessEnv;
  limitBytes?: number;
  threshold?: number;
  sampleIntervalMs?: number;
  now?: () => number;
  readUsage?: () => number;
  readText?: MemoryReader;
  hostTotal?: () => number;
}
export interface MemoryPressureSnapshot {
  limit_bytes: number;
  usage_bytes: number;
  ratio: number;
  threshold: number;
  pressured: boolean;
}

/** Hard safety brake: sheds new heavy upstream/research admissions once cgroup/process memory crosses threshold. */
export class MemoryPressureGuard {
  readonly limitBytes: number;
  readonly threshold: number;
  private readonly sampleIntervalMs: number;
  private readonly now: () => number;
  private readonly readSample: () => { limit: number; usage: number };
  private cached: { at: number; snapshot: MemoryPressureSnapshot } | null = null;
  constructor(options: MemoryPressureOptions = {}) {
    const { readText = tryReadTrimmed, readUsage, hostTotal = totalmem } = options;
    const hostLimit = Math.max(64 * MiB, hostTotal());
    this.limitBytes = options.limitBytes ?? detectMemoryLimitBytes(readText, () => hostLimit);
    this.threshold = pressureRatioLimit(options.threshold ?? options.env?.TAXLAB_MEMORY_PRESSURE_RATIO, 0.85);
    this.sampleIntervalMs = Math.max(0, options.sampleIntervalMs ?? 1000);
    this.now = options.now ?? (() => performance.now());
    this.readSample = readUsage
      ? () => ({ limit: this.limitBytes, usage: Math.max(0, readUsage()) })
      : () => memorySample(readText, hostLimit, () => process.memoryUsage.rss(), options.limitBytes);
  }
  snapshot(): MemoryPressureSnapshot {
    const now = this.now();
    if (this.cached && this.sampleIntervalMs > 0 && now - this.cached.at < this.sampleIntervalMs) return this.cached.snapshot;
    const { limit, usage } = this.readSample();
    const ratio = limit > 0 ? usage / limit : 0;
    const snap: MemoryPressureSnapshot = {
      limit_bytes: limit,
      usage_bytes: usage,
      ratio: Math.round(ratio * 10_000) / 10_000,
      threshold: this.threshold,
      pressured: ratio >= this.threshold,
    };
    this.cached = { at: now, snapshot: snap };
    return snap;
  }
  assertHealthy() {
    if (this.snapshot().pressured) throw new ServiceError(429, 'MEMORY_PRESSURE');
  }
}

type Bucket = { tokens: number; updated: number };
type Pair = { request: Bucket; lookup: Bucket; touched: number };

/** Per-process token buckets for verified principals or anonymous network peers. No queues. */
export class ResourceBudgets {
  readonly limits: typeof defaults;
  private readonly now: () => number;
  private readonly actors = new Map<string, Pair>();
  private readonly authPeers = new Map<string, { bucket: Bucket; touched: number }>();
  private readonly global: Pair;
  constructor(env: NodeJS.ProcessEnv, options: ResourceOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.limits = { ...defaults };
    const envNames: Record<keyof typeof defaults, string> = {
      requestRpm: 'TAXLAB_REQUEST_RPM', actorRequestRpm: 'TAXLAB_REQUEST_RPM_PER_ACTOR',
      lookupRpm: 'TAXLAB_LOOKUP_RPM', actorLookupRpm: 'TAXLAB_LOOKUP_RPM_PER_ACTOR',
      maxActors: 'TAXLAB_MAX_RATE_ACTORS', responseMs: 'TAXLAB_MCP_RESPONSE_MS', responseBytes: 'TAXLAB_MCP_RESPONSE_BYTES',
    };
    for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
      const parse = key === 'lookupRpm' || key === 'actorLookupRpm' ? lookupRateLimit : positiveLimit;
      this.limits[key] = parse(options.limits?.[key] ?? env[envNames[key]], defaults[key]);
    }
    this.global = this.pair(this.limits.requestRpm, this.limits.lookupRpm, this.now());
  }
  private pair(request: number, lookup: number, now: number): Pair {
    return { request: { tokens: request, updated: now }, lookup: { tokens: lookup, updated: now }, touched: now };
  }
  private refill(bucket: Bucket, size: number, now: number) {
    bucket.tokens = Math.min(size, bucket.tokens + Math.max(0, now - bucket.updated) * size / 60_000);
    bucket.updated = Math.max(bucket.updated, now);
  }
  private prune(now: number) {
    for (const [id, value] of this.actors) if (now - value.touched >= 60_000) this.actors.delete(id);
  }
  consume(actor: Actor, kind: 'request' | 'lookup') {
    const [globalSize, actorSize] = kind === 'request'
      ? [this.limits.requestRpm, this.limits.actorRequestRpm]
      : [this.limits.lookupRpm, this.limits.actorLookupRpm];
    if (globalSize === 0 && actorSize === 0) return;
    const now = this.now(), code = kind === 'lookup' ? 'LOOKUP_RATE_LIMIT' : 'REQUEST_RATE_LIMIT';
    if (globalSize > 0) {
      this.refill(this.global[kind], globalSize, now);
    }
    if (actorSize > 0) {
      const key = actorBudgetKey(actor);
      this.prune(now);
      let actorPair = this.actors.get(key);
      if (!actorPair) {
        if (this.actors.size >= this.limits.maxActors) throw new ServiceError(429, 'RATE_ACTOR_CAPACITY');
        // Preserve admission order without allocating identities after global exhaustion.
        if (globalSize > 0 && this.global[kind].tokens < 1) throw new ServiceError(429, code);
        actorPair = this.pair(this.limits.actorRequestRpm, this.limits.actorLookupRpm, now);
        this.actors.set(key, actorPair);
      }
      actorPair.touched = Math.max(actorPair.touched, now);
      this.refill(actorPair[kind], actorSize, now);
      if ((globalSize > 0 && this.global[kind].tokens < 1) || actorPair[kind].tokens < 1) {
        throw new ServiceError(429, code);
      }
      actorPair[kind].tokens--;
    }
    if (globalSize > 0) {
      if (this.global[kind].tokens < 1) throw new ServiceError(429, code);
      this.global[kind].tokens--;
    }
  }
  /** Screen credentialed auth attempts per peer IP before occupying authActive or external auth I/O; refunded on valid auth. */
  admitPreAuth(peerKey: string): () => void {
    const now = this.now(), size = this.limits.actorRequestRpm;
    for (const [id, value] of this.authPeers) if (now - value.touched >= 60_000) this.authPeers.delete(id);
    let entry = this.authPeers.get(peerKey);
    if (!entry) {
      if (this.authPeers.size >= this.limits.maxActors) throw new ServiceError(429, 'RATE_ACTOR_CAPACITY');
      entry = { bucket: { tokens: size, updated: now }, touched: now };
      this.authPeers.set(peerKey, entry);
    }
    entry.touched = Math.max(entry.touched, now);
    this.refill(entry.bucket, size, now);
    if (entry.bucket.tokens < 1) throw new ServiceError(429, 'REQUEST_RATE_LIMIT');
    entry.bucket.tokens--;
    let refunded = false;
    return () => {
      if (refunded) return;
      refunded = true;
      entry.bucket.tokens = Math.min(size, entry.bucket.tokens + 1);
      if (entry.bucket.tokens >= size) this.authPeers.delete(peerKey);
    };
  }
}
