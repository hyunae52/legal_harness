import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryPressureGuard, detectMemoryLimitBytes, readMemoryUsageBytes } from '../dist/resourceBudgets.js';

const MiB = 1024 ** 2;
const parent = '/sys/fs/cgroup/example.slice';
const unit = parent + '/app.service';

test('sibling usage can trigger the parent brake even when the service is idle', () => {
  const files = new Map([['/proc/self/cgroup', '0::/example.slice/app.service'],
    [unit + '/memory.max', String(640 * MiB)], [unit + '/memory.current', String(100 * MiB)],
    [parent + '/memory.max', String(512 * MiB)], [parent + '/memory.current', String(495 * MiB)],
    ['/sys/fs/cgroup/memory.max', 'max'], ['/sys/fs/cgroup/memory.current', String(2048 * MiB)]]);
  const readText = path => files.get(path) ?? null;
  const guard = new MemoryPressureGuard({ readText, sampleIntervalMs: 0 });
  assert.equal(readMemoryUsageBytes(readText), 495 * MiB);
  assert.deepEqual(guard.snapshot(), { limit_bytes: 512 * MiB, usage_bytes: 495 * MiB,
    ratio: 0.9668, threshold: 0.85, pressured: true });
  assert.throws(() => guard.assertHealthy(), e => e.code === 'MEMORY_PRESSURE');

  // Tightest byte ceiling and highest utilization need not belong to the same group.
  files.set(unit + '/memory.max', String(256 * MiB));
  assert.equal(detectMemoryLimitBytes(readText, () => 4096 * MiB), 256 * MiB);
  assert.equal(guard.snapshot().limit_bytes, 512 * MiB);
  files.set(parent + '/memory.current', String(300 * MiB));
  assert.equal(guard.snapshot().ratio, 0.5859);
  guard.assertHealthy();
  files.set(unit + '/memory.current', String(224 * MiB));
  assert.deepEqual(guard.snapshot(), { limit_bytes: 256 * MiB, usage_bytes: 224 * MiB,
    ratio: 0.875, threshold: 0.85, pressured: true });
});

test('an unreadable group never borrows the usage of a different group', () => {
  const files = new Map([['/proc/self/cgroup', '0::/example.slice/app.service'],
    [unit + '/memory.max', String(256 * MiB)],
    [parent + '/memory.max', String(1024 * MiB)], [parent + '/memory.current', String(512 * MiB)]]);
  const readText = path => files.get(path) ?? null;
  const guard = new MemoryPressureGuard({ readText, sampleIntervalMs: 0 });
  assert.equal(guard.snapshot().ratio, 0.5);
  files.set(parent + '/memory.max', 'max');
  assert.equal(readMemoryUsageBytes(readText, () => 20 * MiB), 20 * MiB);
});

test('physical memory bounds each group and an explicit cap applies at the service scope', () => {
  const files = new Map([['/proc/self/cgroup', '0::/example.slice/app.service'],
    [unit + '/memory.max', String(640 * MiB)], [unit + '/memory.current', String(450 * MiB)]]);
  const readText = path => files.get(path) ?? null;
  const guard = new MemoryPressureGuard({ readText, hostTotal: () => 512 * MiB, sampleIntervalMs: 0 });
  assert.deepEqual(guard.snapshot(), { limit_bytes: 512 * MiB, usage_bytes: 450 * MiB,
    ratio: 0.8789, threshold: 0.85, pressured: true });

  files.set(unit + '/memory.max', String(1024 * MiB));
  files.set(unit + '/memory.current', String(224 * MiB));
  files.set(parent + '/memory.max', String(1024 * MiB));
  files.set(parent + '/memory.current', String(600 * MiB));
  const explicit = new MemoryPressureGuard({ readText, hostTotal: () => 2048 * MiB, limitBytes: 256 * MiB, sampleIntervalMs: 0 });
  assert.deepEqual(explicit.snapshot(), { limit_bytes: 256 * MiB, usage_bytes: 224 * MiB,
    ratio: 0.875, threshold: 0.85, pressured: true });
  files.set(unit + '/memory.current', String(80 * MiB));
  assert.equal(explicit.snapshot().ratio, 0.5859);
  explicit.assertHealthy();
});
