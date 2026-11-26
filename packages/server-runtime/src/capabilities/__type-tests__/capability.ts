import { capability } from '../index';
import type { Capability, CapabilityCommandContext, CapabilitySpec, CapabilityWorker } from '../types';
import type { Declaration } from '../../library';

const number = (value: unknown): value is number => typeof value === 'number';
const declaration = capability({
  id: 'test:typed', contract: 1, profile: 'v1', implementation: '1.0.0',
  accept: { command: number, checkpoint: number, snapshot: number, result: number },
  worker: (_context, checkpoint): CapabilityWorker<number, number, number, number> => {
    let value = checkpoint ?? 0;

    return {
      command: (amount, context: CapabilityCommandContext): number => {
        context.assertActive(); value += amount;

        return value;
      },
      checkpoint: (): number => value, snapshot: (): number => value, stop: (): void => {},
    };
  },
}) satisfies Declaration<Capability<number, number, number, number>>;

declare const handle: ReturnType<typeof declaration.install>['value'];
const result: Promise<number> = handle.request('unit', 1);

// @ts-expect-error Commands are inferred from the library guard.
handle.request('unit', 'wrong');
// @ts-expect-error Consumers cannot publish snapshots through the observable.
handle.state('unit').set(3);
// @ts-expect-error Execution targets belong to the elected provider.
handle.create('unit', 0, 'another_addon');
// @ts-expect-error Recovery uses the elected provider, not a caller-selected target.
handle.recover('unit', 'rebuild', 'another_addon');
void result;
void declaration;

const localOnly: CapabilitySpec<number, number, number, number> = {
  id: 'test:local', contract: 1, profile: 'v1',
  accept: { command: number, checkpoint: number, snapshot: number, result: number },
  // @ts-expect-error Capability execution is owned by an in-game worker.
  backend: {},
};

void localOnly;
