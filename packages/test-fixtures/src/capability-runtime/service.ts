import { Runtime, capability, type Capability, type CapabilitySpec } from '@bedrock-core/server-runtime';
import { system } from '@minecraft/server';

export const CONTROLLER = 'capability_controller';
export const CONTROL = 'capability-test:control';
export const KEY = `${encodeURIComponent('test:capability')}@1:counter-v1`;
export interface Counter { value: number; ticks: number; padding: string }
export interface Command { amount: number; delay: number }
export const statistics = { created: 0, stopped: 0 };

export function wait(ticks: number): Promise<void> { return new Promise((resolve) => { system.runTimeout(resolve, ticks); }); }

function isCounter(value: unknown): value is Counter {
  return typeof value === 'object' && value !== null && 'value' in value && 'ticks' in value && 'padding' in value
    && typeof value.value === 'number' && typeof value.ticks === 'number' && typeof value.padding === 'string';
}

export function spec(version?: string): CapabilitySpec<Command, Counter, Counter, number> {
  return {
    id: 'test:capability', contract: 1, profile: 'counter-v1', settleTicks: 5,
    ...(version ? { implementation: version } : {}),
    accept: {
      command: (value): value is Command => typeof value === 'object' && value !== null && 'amount' in value && 'delay' in value && typeof value.amount === 'number' && typeof value.delay === 'number',
      checkpoint: isCounter, snapshot: isCounter, result: (value): value is number => typeof value === 'number',
    },
    ...(version
      ? { worker: (_context, checkpoint): ReturnType<NonNullable<CapabilitySpec<Command, Counter, Counter, number>['worker']>> => {
          const state = { ...(checkpoint ?? { value: 0, ticks: 0, padding: '' }) };

          statistics.created++;

          return {
            command: async (command, context): Promise<number> => {
              if (command.delay) { await wait(command.delay); }

              if (command.amount === -999) { throw new Error('fixture application rejected command'); }

              context.assertActive();
              state.value += command.amount;

              return state.value;
            },
            tick: (context): void => { context.assertActive(); state.ticks++; },
            checkpoint: (): Counter => ({ ...state }), snapshot: (): Counter => ({ ...state }),
            stop: (): void => { statistics.stopped++; },
          };
        } }
      : {}),
  };
}

interface Fixture { core: Runtime; primary: Capability<Command, Counter, Counter, number>; other: Capability<Command, Counter, Counter, number> | undefined; alternate: Capability<Command, Counter, Counter, number> | undefined }

export function start(role: 'a' | 'b' | 'c' | 'controller'): Fixture {
  const core = new Runtime();
  const version = role === 'controller' ? undefined : role === 'a' ? '1.2.0' : '1.10.0';
  const declared = core.register({
    manifest: { format_version: 3, namespace: 'capability_' + (role), header: { name: role, version: '1.0.0' }, modules: [] },
    primary: capability(spec(version)),
  });
  const other = role === 'a' || role === 'controller' ? core.capabilities.define({ ...spec(version), contract: 2 }) : undefined;
  const alternate = role === 'c' || role === 'controller' ? core.capabilities.define({ ...spec(version), profile: 'another-engine' }) : undefined;
  const heap = globalThis as typeof globalThis & { capabilityRuntimeRealm?: string };

  heap.capabilityRuntimeRealm = role;
  core.capabilities.node.rpc.onRequest(CONTROL, async (value, from): Promise<unknown> => {
    if (from !== CONTROLLER || typeof value !== 'object' || value === null || !('op' in value)) { throw new Error('fixture control denied'); }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Trusted fixture controller; business RPC guards are exercised separately.
    const request = value as { op: string; unit: string; policy: 'adopt' | 'rebuild' | 'drop'; checkpoint?: Counter };

    switch (request.op) {
      case 'info': return { id: core.id, incarnation: core.capabilities.node.bus.instanceId, realm: heap.capabilityRuntimeRealm, coordinator: declared.primary.coordinator.get() ?? null, assignments: declared.primary.assignments.get(), recoverable: declared.primary.recoverable.get(), ...statistics };
      case 'recover': return (await declared.primary.recover(request.unit, request.policy, request.checkpoint)) ?? null;
      case 'withdraw': declared.primary.stop();

        return true;
      default: throw new Error('unknown fixture control operation');
    }
  });

  return { core, primary: declared.primary, other, alternate };
}
