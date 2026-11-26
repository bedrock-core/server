import type { CapabilityContext, CapabilitySpec, CapabilityWorker } from './types';
import { positive, text } from './wire';

type Contract<C, P, S, R> = Pick<CapabilitySpec<C, P, S, R>, 'id' | 'contract' | 'profile' | 'accept'>;

/** A local implementation with its Minecraft services supplied by the owning library. */
export interface CapabilityWorkerDefinition<C, P, S, R, E = undefined, W extends CapabilityWorker<C, P, S, R> = CapabilityWorker<C, P, S, R>> extends Contract<C, P, S, R> {
  worker(context: CapabilityContext, checkpoint: P | undefined, environment: E): W;
}

export interface BoundCapabilityWorker<C, P, S, R, W extends CapabilityWorker<C, P, S, R> = CapabilityWorker<C, P, S, R>> extends Contract<C, P, S, R> {
  worker(context: CapabilityContext, checkpoint: P | undefined): W;
}

/** Validate one worker contract before binding it to local services. */
export function defineCapabilityWorker<C, P, S, R, E = undefined, W extends CapabilityWorker<C, P, S, R> = CapabilityWorker<C, P, S, R>>(definition: CapabilityWorkerDefinition<C, P, S, R, E, W>): CapabilityWorkerDefinition<C, P, S, R, E, W> {
  if (!text(definition.id) || !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(definition.id) || !positive(definition.contract) || !text(definition.profile)
    || typeof definition.worker !== 'function' || !definition.accept || Object.keys(definition.accept).length !== 4
    || !['command', 'checkpoint', 'snapshot', 'result'].every(key => typeof Reflect.get(definition.accept, key) === 'function')) { throw new Error('invalid capability worker definition'); }

  return Object.freeze({ ...definition, accept: Object.freeze({ ...definition.accept }) });
}

/** Bind services without changing the worker contract or exposing them across addons. */
export function bindCapabilityWorker<C, P, S, R, E, W extends CapabilityWorker<C, P, S, R>>(definition: CapabilityWorkerDefinition<C, P, S, R, E, W>, environment: E): BoundCapabilityWorker<C, P, S, R, W> {
  return { id: definition.id, contract: definition.contract, profile: definition.profile, accept: definition.accept,
    worker: (context, initial): W => definition.worker(context, initial, environment),
  };
}
