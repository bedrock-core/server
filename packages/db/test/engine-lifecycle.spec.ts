import { afterEach, describe, expect, it, vi } from 'vitest';
import { schema } from '../src/index';

const engine = vi.hoisted(() => ({
  loads: new Set<(event: { entity: { isValid: boolean } }) => void>(),
  spawns: new Set<(event: { player: { isValid: boolean }; initialSpawn: boolean }) => void>(),
  leaves: new Set<(event: { player: unknown }) => void>(),
  removals: new Set<(event: { removedEntity: { isValid: boolean } }) => void>(),
  shutdown: new Set<() => void>(),
  tasks: new Map<number, () => void>(),
  next: 0,
}));

vi.mock('@minecraft/server', async () => {
  const { WorldStub, DimensionStub } = await import('./stubs');

  class NativeStub {}

  return {
    Block: NativeStub, ContainerSlot: NativeStub, Dimension: NativeStub,
    Entity: NativeStub, ItemStack: NativeStub, World: NativeStub,
    system: {
      beforeEvents: {
        shutdown: {
          subscribe(callback: () => void): typeof callback {
            engine.shutdown.add(callback);

            return callback;
          },
          unsubscribe(callback: () => void): void { engine.shutdown.delete(callback); },
        },
      },
      run: (callback: () => void): number => {
        const id = ++engine.next;

        engine.tasks.set(id, callback);

        return id;
      },
      clearRun: (id: number): void => { engine.tasks.delete(id); },
    },
    world: Object.assign(new WorldStub(), {
      getDimension: (id: string) => new DimensionStub(id),
      afterEvents: {
        playerSpawn: {
          subscribe: (callback: (event: { player: { isValid: boolean }; initialSpawn: boolean }) => void): typeof callback => {
            engine.spawns.add(callback);

            return callback;
          },
          unsubscribe: (callback: (event: { player: { isValid: boolean }; initialSpawn: boolean }) => void): void => { engine.spawns.delete(callback); },
        },
        entityLoad: {
          subscribe: (callback: (event: { entity: { isValid: boolean } }) => void): typeof callback => {
            engine.loads.add(callback);

            return callback;
          },
          unsubscribe: (callback: (event: { entity: { isValid: boolean } }) => void): void => { engine.loads.delete(callback); },
        } },
      beforeEvents: { entityRemove: {
        subscribe(callback: (event: { removedEntity: { isValid: boolean } }) => void): typeof callback {
          engine.removals.add(callback);

          return callback;
        },
        unsubscribe(callback: (event: { removedEntity: { isValid: boolean } }) => void): void { engine.removals.delete(callback); },
      }, playerLeave: {
        subscribe: (callback: (event: { player: unknown }) => void): typeof callback => {
          engine.leaves.add(callback);

          return callback;
        },
        unsubscribe: (callback: (event: { player: unknown }) => void): void => { engine.leaves.delete(callback); },
      } },
    }),
  };
});

const { engineLifecycle, createEngineDb } = await import('../src/minecraft');
const { world, system } = await import('@minecraft/server');

afterEach(() => {
  vi.restoreAllMocks();
  engine.loads.clear();
  engine.spawns.clear();
  engine.leaves.clear();
  engine.removals.clear();
  engine.shutdown.clear();
  engine.tasks.clear();
});

describe('engine lifecycle ownership', () => {
  it('stops only the requested owner and detaches the shutdown hook after the last stop', () => {
    const a = createEngineDb('manual'), b = createEngineDb('manual');
    const options = { schema: schema<{ value: number }>(), coalesce: true };

    a.collection('a', options).for(world).set({ value: 42 });
    b.collection('b', options);
    expect(engine.shutdown.size).toBe(1);
    expect(() => b.collection('a', options)).toThrow(/manual.*a/);
    a.stop();
    expect(engine.shutdown.size).toBe(1);
    expect(b.collection('a', options).for(world).get()).toEqual({ value: 42 });
    b.stop();
    expect(engine.shutdown.size).toBe(0);
    expect(engine.removals.size).toBe(0);
  });

  it('flushes pending writes and indexes on shutdown without restricted unsubscriptions', () => {
    const queued = createEngineDb('shutdown'), plain = createEngineDb('shutdown');
    const options = { schema: schema<{ value: number }>() };
    const doc = queued.collection('queued', { ...options, coalesce: true }).for(world);
    const direct = plain.collection('direct', options);
    const remove = vi.spyOn(system.beforeEvents.shutdown, 'unsubscribe');
    const detach = vi.spyOn(world.beforeEvents.playerLeave, 'unsubscribe');

    doc.set({ value: 7 });
    direct.for(world.getDimension('nether')).set({ value: 8 });
    expect(engine.tasks.size).toBe(2);

    for (const stop of engine.shutdown) { stop(); }

    expect(world.getDynamicProperty('core-db:shutdown:world::queued:doc')).toContain('"value":7');
    expect(world.getDynamicProperty('core-db:shutdown:index:direct:0')).toBe('dimension:nether');
    expect(engine.tasks.size).toBe(0);
    expect(remove).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    expect(() => doc.get()).toThrow('stopped');
    expect(() => direct.for(world)).toThrow('stopped');
    queued.stop();
    plain.stop();
  });

  it('finishes stopping independent databases after a failed final write', () => {
    const first = createEngineDb('one'), second = createEngineDb('two');
    const options = { schema: schema<{ value: number }>(), coalesce: true };

    first.collection('pending', options).for(world).set({ value: 1 });
    second.collection('pending', options).for(world).set({ value: 2 });
    vi.spyOn(world, 'setDynamicProperty').mockImplementationOnce(() => { throw new Error('write failed'); });

    for (const stop of engine.shutdown) { expect(stop).toThrow(AggregateError); }

    expect(world.getDynamicProperty('core-db:two:world::pending:doc')).toContain('"value":2');
    expect(engine.tasks.size).toBe(0);
    expect(() => first.flush()).toThrow('stopped');
    expect(() => second.flush()).toThrow('stopped');
  });

  it('cancels scheduled work and removes the exact SDK callbacks on disposal', () => {
    const cancel = engineLifecycle.schedule(vi.fn());
    const detach = engineLifecycle.attach({ loaded: vi.fn(), leaving: vi.fn() });

    expect(engine.tasks.size).toBe(1);
    expect(engine.loads.size).toBe(1);
    expect(engine.spawns.size).toBe(1);
    expect(engine.leaves.size).toBe(1);
    expect(engine.removals.size).toBe(1);
    cancel();
    detach();
    detach();
    expect(engine.tasks.size).toBe(0);
    expect(engine.loads.size).toBe(0);
    expect(engine.spawns.size).toBe(0);
    expect(engine.leaves.size).toBe(0);
    expect(engine.removals.size).toBe(0);
  });

  it('flushes a valid entity before it leaves the world', () => {
    const leaving = vi.fn();
    const detach = engineLifecycle.attach({ loaded: vi.fn(), leaving });
    const entity = { isValid: true };

    for (const remove of engine.removals) {
      remove({ removedEntity: entity });
      remove({ removedEntity: { isValid: false } });
    }

    expect(leaving.mock.calls).toEqual([[entity]]);
    detach();
  });

  it('recovers valid entities and players on both initial spawn and respawn', () => {
    const loaded = vi.fn();
    const detach = engineLifecycle.attach({ loaded, leaving: vi.fn() });
    const entity = { isValid: true };
    const player = { isValid: true };

    for (const load of engine.loads) { load({ entity }); }

    for (const spawn of engine.spawns) {
      spawn({ player, initialSpawn: true });
      spawn({ player, initialSpawn: false });
      spawn({ player: { isValid: false }, initialSpawn: true });
    }

    for (const load of engine.loads) { load({ entity: { isValid: false } }); }

    expect(loaded.mock.calls).toEqual([[entity], [player], [player]]);
    detach();
  });

  it('rolls back entity loading if player-spawn subscription fails', () => {
    vi.spyOn(world.afterEvents.playerSpawn, 'subscribe').mockImplementation(() => { throw new Error('spawn attach failed'); });
    expect(() => engineLifecycle.attach({ loaded: vi.fn(), leaving: vi.fn() })).toThrow('spawn attach failed');
    expect(engine.loads.size).toBe(0);
    expect(engine.spawns.size).toBe(0);
    expect(engine.leaves.size).toBe(0);
  });

  it('rolls back load subscriptions if the leave subscription fails', () => {
    vi.spyOn(world.beforeEvents.playerLeave, 'subscribe').mockImplementation(() => { throw new Error('attach failed'); });
    expect(() => engineLifecycle.attach({ loaded: vi.fn(), leaving: vi.fn() })).toThrow('attach failed');
    expect(engine.loads.size).toBe(0);
    expect(engine.spawns.size).toBe(0);
  });

  it('attempts all remaining unsubscriptions when one cleanup throws', () => {
    const detach = engineLifecycle.attach({ loaded: vi.fn(), leaving: vi.fn() });
    const leave = vi.spyOn(world.beforeEvents.playerLeave, 'unsubscribe').mockImplementation(() => { throw new Error('detach failed'); });

    expect(detach).toThrow(AggregateError);
    expect(leave).toHaveBeenCalledTimes(1);
    expect(engine.loads.size).toBe(0);
    expect(engine.spawns.size).toBe(0);
    expect(() => detach()).not.toThrow();
  });
});
