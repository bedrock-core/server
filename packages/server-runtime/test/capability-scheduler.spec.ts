import { expect, it } from 'vitest';
import { CapabilityTaskQueue } from '../src/capabilities/scheduler';

it('retains the next ready unit when asynchronous availability changes each tick', () => {
  const queue = new CapabilityTaskQueue();
  const calls: string[] = [];
  let now = 0;

  for (let tick = 0; tick < 60; tick++) {
    const keys = tick % 2 ? ['a', 'b', 'c', 'd'] : ['external', 'a', 'b', 'c', 'd'];
    const result = queue.run(keys.map(key => ({ key, run(): void { calls.push(key); now += 5; } })), 4, () => now);

    expect(result.executed).toBe(1);
  }

  for (const key of ['a', 'b', 'c', 'd']) {
    const positions = calls.flatMap((value, i) => value === key ? [i] : []);

    expect(positions.length).toBeGreaterThanOrEqual(10);
    expect(positions.slice(1).every((value, i) => value - positions[i] <= 5)).toBe(true);
  }
});

it('runs each ready unit at most once and admits one callback beyond a soft budget', () => {
  const queue = new CapabilityTaskQueue();
  let now = 0, count = 0;
  const task = (key: string, cost: number): { key: string; run(): void } => ({ key, run(): void { count++; now += cost; } });

  expect(queue.run([task('a', 10), task('b', 1)], 4, () => now)).toEqual({ executed: 1, deferred: 1, elapsedMs: 10 });
  expect(queue.run([task('a', 0), task('b', 0)], 4, () => now)).toEqual({ executed: 2, deferred: 0, elapsedMs: 0 });
  expect(count).toBe(3);
  expect(queue.run([], 4, () => now)).toEqual({ executed: 0, deferred: 0, elapsedMs: 0 });
});
