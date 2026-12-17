import { describe, expect, it, vi } from 'vitest';
import { bindCapabilityWorker, defineCapabilityWorker, type CapabilityWorkerDefinition } from '../src/capabilities/definition';
import { LocalCapabilityExecution } from '../src/capabilities/execution';
import type { CapabilityContext } from '../src/capabilities/types';

interface State { value: number; ticks: number }
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const state = (value: unknown): value is State => typeof value === 'object' && value !== null && 'value' in value && number(value.value) && 'ticks' in value && number(value.ticks);
const context: CapabilityContext = { assignment: { unit: 'one', generation: 1, coordinator: { addon: 'test', incarnation: 'c1', term: 1 }, worker: { addon: 'test', incarnation: 'c1' } }, isActive: () => true, assertActive() {} };

function definition(): CapabilityWorkerDefinition<number, State, State, number, { multiplier: number }> {
  return defineCapabilityWorker({ id: 'test:local', contract: 1, profile: 'counter-v1',
    accept: { command: number, checkpoint: state, snapshot: state, result: number },
    worker(_context: CapabilityContext, initial: State | undefined, services: { multiplier: number }) {
      const data = { value: 0, ticks: 0, ...initial };

      return { command(amount: number): number {
        data.value += amount * services.multiplier;

        return data.value;
      },
      tick(call: { elapsedTicks: number }): void { data.ticks += call.elapsedTicks; },
      checkpoint: (): State => ({ ...data }), snapshot: (): State => ({ ...data }), stop(): void {},
      };
    },
  });
}

describe('in-game capability worker definitions', () => {
  it('binds local services while preserving contract guards and independent worker state', () => {
    const declared = definition();
    const bound = bindCapabilityWorker(declared, { multiplier: 2 });
    const a = bound.worker(context, undefined), b = bound.worker(context, { value: 4, ticks: 1 });

    expect(a.command(3, { ...context, client: context.assignment.worker, sequence: 1 })).toBe(6);
    expect(b.snapshot()).toEqual({ value: 4, ticks: 1 });
    expect(bound.accept).toBe(declared.accept);
    expect(Object.isFrozen(declared.accept)).toBe(true);
  });

  it('rejects malformed contracts before constructing a worker', () => {
    const declared = definition();

    expect(() => defineCapabilityWorker({ ...declared, contract: 0 })).toThrow('invalid capability worker definition');
    expect(() => defineCapabilityWorker({ ...declared, id: 'unqualified' })).toThrow('invalid capability worker definition');
  });

  it('rejects asynchronous ticks so work cannot overlap later commands', () => {
    const declared = definition();
    const worker = bindCapabilityWorker(declared, { multiplier: 1 }).worker(context, undefined);
    const tick = vi.fn(() => Promise.resolve());
    const execution = new LocalCapabilityExecution({ ...worker, tick }, { context, accept: declared.accept,
      checkpoint: { hasCheckpoint: false, checkpoint: null, clients: [], results: [] },
      limits: { maxUnits: 1, maxPending: 8, maxClients: 8, historySize: 8, maxPayloadBytes: 32768, publishEveryTicks: 1 },
    });

    expect(() => execution.tick({ tick: 1, elapsedTicks: 1 })).toThrow('capability tick must be synchronous');
    expect(tick).toHaveBeenCalledOnce();
  });
});
