import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsFrom, inspectCase, compareWorkloads } from './capability-watchdog-report.mjs';

const plan = { id: 'probe', mode: 'packs', iterations: 20, repeats: 1, startTick: 10 };
const line = event => `[Scripting][warning] WATCHDOG_PROBE ${JSON.stringify(event)}\n`;
const end = shard => ({ kind: 'end', role: ['a', 'b', 'c'][shard], id: plan.id, tick: 10, at: 1040 + shard * 20, start: 1020 + shard * 20, startTick: 10, elapsedMs: 20, sample: 0, shards: [shard], checksums: [{ shard, checksum: shard + 1 }] });

test('rejects a partial workload even when the process survives', () => {
  const result = inspectCase(line(end(0)), plan, [1, 2, 3]);

  assert.equal(result.complete, false);
  assert.equal(result.completedShards, 1);
});
test('rejects duplicate or incorrect computation', () => {
  assert.throws(() => inspectCase(line(end(0)) + line(end(0)), plan, [1, 2, 3]), /duplicate/);
  assert.throws(() => inspectCase(line(end(0)), plan, [0, 2, 3]), /checksum/);
});
test('rejects work moved to another pack or tick', () => {
  assert.throws(() => inspectCase(line({ ...end(0), role: 'b' }), plan, [1, 2, 3]), /owner/);
  assert.throws(() => inspectCase(line({ ...end(0), tick: 11, startTick: 11 }), plan, [1, 2, 3]), /execution tick/);
});
test('does not confuse spike warnings with watchdog termination', () => {
  const spike = '[Watchdog] 180 ms script spike detected in behavior pack';
  const hang = '[Watchdog] 10000 ms script hang detected in behavior pack';

  assert.equal(inspectCase(spike, plan, []).critical.length, 0);
  assert.equal(inspectCase(hang, plan, []).critical.length, 1);
  assert.equal(inspectCase('[ERROR] [Scripting] [worker] TypeError: broken', plan, []).unexpectedErrors.length, 1);
});
test('verifies all shards and measures observer stalls across advancing ticks', () => {
  const transcript = line({ kind: 'heartbeat', role: 'observer', tick: 0, at: 1 })
    + [0, 1, 2].map(shard => line(end(shard))).join('')
    + line({ kind: 'heartbeat', role: 'observer', tick: 20, at: 1060 });
  const result = inspectCase(transcript, plan, [1, 2, 3]);

  assert.equal(result.complete, true);
  assert.deepEqual(result.observerMaxHeartbeatGap, { ms: 1059, ticks: 20 });
  assert.deepEqual(result.sampleTicks, [[10]]);
  assert.equal(eventsFrom('unrelated log\n').length, 0);
});
test('refuses to compare layouts with different operation counts', () => {
  const records = ['single', 'callbacks', 'packs'].map(mode => ({ plan: { ...plan, id: `slow-${mode}`, iterations: mode === 'packs' ? 10 : 20 } }));

  assert.throws(() => compareWorkloads(records), /unequal workload/);
});
