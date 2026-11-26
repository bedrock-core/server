import type { Declaration, Installation } from '../library';
import type { Capability, CapabilitySpec } from './types';

/** Install a typed shared service in the runtime's one register() call. */
export function capability<C, P, S, R>(spec: CapabilitySpec<C, P, S, R>): Declaration<Capability<C, P, S, R>> {
  return {
    install: (core): Installation<Capability<C, P, S, R>> => {
      const handle = core.capabilities.define(spec);

      return { value: handle, stop: () => handle.stop() };
    },
  };
}

export type * from './types';
export { bindCapabilityWorker, defineCapabilityWorker } from './definition';
export type { BoundCapabilityWorker, CapabilityWorkerDefinition } from './definition';
export type { CapabilityRegistry } from './registry';
