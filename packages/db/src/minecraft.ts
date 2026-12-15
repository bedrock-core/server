/**
 * The engine half — the only file in this package that imports `@minecraft/server`.
 *
 * `engineClassifier` recognizes targets by class, which is exact where the structural test reads
 * members; `engineLocator` finds a kept target again through the world — an entity by id, a block
 * by dimension and location — so a stale handle is never dereferenced; `createEngineResolver` and
 * `createEngineDb` bind both to the real world.
 */
import type { Unsubscribe } from '@bedrock-core/observable';
import { Block, ContainerSlot, Dimension, Entity, ItemStack, World, system, world, type BlockCustomComponent } from '@minecraft/server';
import { createDb, parseBlockIdentity, type Db, type Lifecycle, type Locator } from './collection';
import { createResolver, structuralClassifier, type Classifier, type Resolver, type TargetKind } from './resolve';

/** The engine's classifier: a target's kind by `instanceof`. */
export const engineClassifier: Classifier = {
  kindOf(target: unknown): TargetKind {
    if (target instanceof World) {
      return 'world';
    }

    if (target instanceof ItemStack) {
      return 'itemStack';
    }

    if (target instanceof ContainerSlot) {
      return 'slot';
    }

    if (target instanceof Block) {
      return 'block';
    }

    if (target instanceof Entity) {
      return 'entity';
    }

    if (target instanceof Dimension) {
      return 'dimension';
    }

    return structuralClassifier.kindOf(target);
  },
};

/** The engine's locator: an entity by id, a block by dimension and location, the world as itself. */
export const engineLocator: Locator = {
  bind(target: unknown): () => unknown {
    if (target instanceof Entity) {
      const id = target.id;

      return (): unknown => world.getEntity(id);
    }

    if (target instanceof Block) {
      const { dimension, location } = target;

      return (): unknown => {
        try {
          return dimension.getBlock(location);
        } catch {
          return undefined;
        }
      };
    }

    if (target instanceof ContainerSlot) {
      return (): unknown => (target.isValid ? target : undefined);
    }

    return (): unknown => target;
  },

  fromIdentity(kind: TargetKind, identity: string): unknown {
    switch (kind) {
      case 'world':
        return world;

      case 'entity':
        return world.getEntity(identity);

      case 'dimension':
        try {
          return world.getDimension(identity);
        } catch {
          return undefined;
        }

      case 'block': {
        const parsed = parseBlockIdentity(identity);

        if (parsed === undefined) {
          return undefined;
        }

        try {
          return world.getDimension(parsed.dimensionId).getBlock(parsed);
        } catch {
          return undefined;
        }
      }

      default:
        return undefined;
    }
  },
};

/** A resolver over the engine's world. */
export function createEngineResolver(namespace: string): Resolver {
  return createResolver({ world, namespace, classify: engineClassifier });
}

const shutdownTasks = new Set<() => void>();
let shuttingDown = false;

function shutdown(): void {
  const errors: unknown[] = [];

  shuttingDown = true;

  try {
    for (const stop of shutdownTasks) {
      try { stop(); } catch (error) { errors.push(error); }
    }
  } finally {
    shuttingDown = false;
  }

  if (errors.length > 0) { throw new AggregateError(errors, 'database shutdown failed'); }
}

/** One shutdown listener per addon. Only coalescing collections need entity events. */
export const engineLifecycle: Lifecycle = {
  onShutdown(stop): Unsubscribe {
    if (shuttingDown) { throw new Error('[db] cannot open a database during shutdown'); }

    if (shutdownTasks.size === 0) { system.beforeEvents.shutdown.subscribe(shutdown); }

    shutdownTasks.add(stop);

    return (): void => {
      if (shutdownTasks.delete(stop) && !shuttingDown && shutdownTasks.size === 0) {
        system.beforeEvents.shutdown.unsubscribe(shutdown);
      }
    };
  },

  schedule(flush): Unsubscribe {
    const task = system.run(flush);

    return (): void => { system.clearRun(task); };
  },

  tick: (): number => system.currentTick,

  attach({ loaded, leaving }): Unsubscribe {
    const releases: Unsubscribe[] = [];

    const detach = (): void => {
      const errors: unknown[] = [];

      for (const release of releases.splice(0).reverse()) {
        try { release(); } catch (error) { errors.push(error); }
      }

      if (errors.length > 0) { throw new AggregateError(errors, 'database engine cleanup failed'); }
    };

    try {
      const onLoad = world.afterEvents.entityLoad.subscribe(({ entity }) => {
        if (entity.isValid) { loaded(entity); }
      });

      releases.push(() => { world.afterEvents.entityLoad.unsubscribe(onLoad); });
      const onSpawn = world.afterEvents.playerSpawn.subscribe(({ player }) => {
        if (player.isValid) { loaded(player); }
      });

      releases.push(() => { world.afterEvents.playerSpawn.unsubscribe(onSpawn); });
      const onLeave = world.beforeEvents.playerLeave.subscribe(({ player }) => { leaving(player); });

      releases.push(() => { world.beforeEvents.playerLeave.unsubscribe(onLeave); });
      const onRemove = world.beforeEvents.entityRemove.subscribe(({ removedEntity }) => {
        if (removedEntity.isValid) { leaving(removedEntity); }
      });

      releases.push(() => { world.beforeEvents.entityRemove.unsubscribe(onRemove); });

      // The engine discards its listeners when the world closes. Unsubscribe is restricted there.
      return (): void => { if (!shuttingDown) { detach(); } };
    } catch (error) {
      try { detach(); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'database engine setup and cleanup failed', { cause: cleanupError });
      }

      throw error;
    }
  },
};

/** Opens addon-local storage. Stop it explicitly to release its collections before world shutdown. */
export function createEngineDb(namespace: string, log?: (message: string) => void): Db {
  return createDb({ world, namespace, classify: engineClassifier, locate: engineLocator, lifecycle: engineLifecycle, log });
}

/**
 * The custom component that keeps block indexes honest. Register it once in `startup` and add it
 * to every block type a block collection accepts — a block type that references a component nobody
 * registered is removed from the world, so the registration is not optional:
 *
 * ```ts
 * system.beforeEvents.startup.subscribe(({ blockComponentRegistry }) => {
 *   blockComponentRegistry.registerCustomComponent('papi:db_block', blockCleanup(db));
 * });
 * ```
 *
 * `onBreak` fires for every removal — player, explosion, `/setblock` and `/fill` in either mode,
 * script `setPermutation` (measured) — with the block already air, so the identity comes from the
 * event's location and broken permutation, never from the block.
 */
export function blockCleanup(db: Db): BlockCustomComponent {
  return {
    onBreak({ block, brokenBlockPermutation, dimension }): void {
      db.blockRemoved(dimension.id, block.location, brokenBlockPermutation.type.id);
    },
  };
}
