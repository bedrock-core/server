import { EntityInitializationCause, EquipmentSlot, GameMode, ItemStack, system, world, type Block, type BlockPermutation, type Dimension, type Entity, type EntityDamageSource, type EntityDieAfterEvent, type EntityItemDropAfterEvent, type EntitySpawnAfterEvent, type PlayerBreakBlockBeforeEvent, type PlayerBreakBlockAfterEvent, type Vector3 } from '@minecraft/server';
import type { Declaration, Installation, InstallationLifetime } from '../library';
import { defineRegistry } from '../registries/registration';
import { applyDropRules, compileLoot, lootMark, matchEntityRules, materialize, type DropRule, type LootExtensions } from './compile';
import { isLootData, lootKinds, type LootConditionRegistry, type LootContext, type LootData, type LootFunctionRegistry, type PublishedLoot } from './data';
import { deliverGround, observeLoot } from './delivery';
import { at, each, next, type Result } from './evaluation';
import { routeHandlers } from './handlers';
import { scoreReader } from './scores';
import { componentReader } from './components';
import { RuleIndex } from './rule-index';
import { publishNativeLootReferences } from './contract';

const registry = { id: 'core:loot', contract: 1, accepts: isLootData };
const deathWindow = 60; // in ticks
const lootEventUnit = 'loot-events';
const empty = (value: unknown): value is null => value === null;

export interface LootOptions {
  /** Addon-owned tables and references available to explicit local rolls. */
  readonly local?: Omit<LootData, 'modifiers'>;
  /** Implement a declared condition in this addon's script realm. */
  readonly conditions?: { [K in keyof LootConditionRegistry]?: (node: Readonly<LootConditionRegistry[K]>, context: LootContext) => boolean };
  /** Return the updated stack, or undefined to discard it. */
  readonly functions?: { [K in keyof LootFunctionRegistry]?: (node: Readonly<LootFunctionRegistry[K]>, item: ItemStack, context: LootContext) => ItemStack | undefined };
}

export interface LootService {
  /** Roll a published or local named table using a supplied context snapshot. */
  roll(id: string, context?: LootContext): ItemStack[];
  /** Roll a table that can request a handler from a required addon. */
  rollAsync(id: string, context?: LootContext): Promise<ItemStack[]>;
  /** Atomically replace this addon's published definitions. Invalid ownership throws. */
  replace(data: LootData): void;
}

export interface InstalledLoot extends LootService {
  configure(options: LootOptions, lifetime: InstallationLifetime): void;
}

declare module '@bedrock-core/server-runtime' {
  interface RuntimeServices { 'core:loot': InstalledLoot }
}

function owned(value: unknown, namespace: string): PublishedLoot {
  if (!isLootData(value)) { throw new TypeError('Invalid loot data'); }

  for (const kind of lootKinds) {
    for (const record of value[kind] ?? []) {
      if (!record.id.startsWith(`${namespace}:`)) { throw new TypeError(`Loot definition '${record.id}' must belong to '${namespace}'`); }
    }
  }

  return publishNativeLootReferences(value, namespace);
}

type EntitySnapshot = Pick<LootContext, 'isBaby' | 'entityComponents'>;

function entityState(entity: Entity, components: ReturnType<typeof componentReader>): EntitySnapshot {
  const isBaby = entity.hasComponent('minecraft:is_baby');

  return { isBaby, entityComponents: components.read('this', entity, isBaby) };
}

function entityContext(entity: Entity, scores: ReturnType<typeof scoreReader>, state: EntitySnapshot, components: ReturnType<typeof componentReader>): LootContext {
  return { entity: entity.typeId, dimension: entity.dimension.id, entityTags: entity.getTags(), ...state,
    entityName: entity.nameTag || undefined, entityScores: scores('this', entity), ...components.values('this', entity) };
}

function deathContext(entity: Entity, source: EntityDamageSource, scores: ReturnType<typeof scoreReader>, components: ReturnType<typeof componentReader>): LootContext {
  const killer = source.damagingEntity;
  const tool = killer?.isValid && killer.typeId === 'minecraft:player'
    ? killer.getComponent('minecraft:equippable')?.getEquipment(EquipmentSlot.Mainhand)
    : undefined;

  return { ...entityContext(entity, scores, entityState(entity, components), components), killer: killer?.typeId, ...(killer?.isValid && {
    killerComponents: components.read('attacker', killer), ...components.values('attacker', killer),
    killerTags: killer.getTags(), killerName: killer.nameTag || undefined, killerScores: scores('attacker', killer),
  }), ...(tool && { tool }) };
}

function lootHandlers(owner: string, options: LootOptions): LootExtensions {
  const conditions: NonNullable<LootExtensions['conditions']> = {};
  const functions: NonNullable<LootExtensions['functions']> = {};

  for (const [id, handler] of Object.entries<unknown>(options.conditions ?? {})) {
    if (!id.startsWith(owner + ':') || typeof handler !== 'function') { throw new TypeError(`Invalid condition handler '${id}' for '${owner}'`); }

    conditions[id] = node => (context): boolean => handler(node, context) === true;
  }

  for (const [id, handler] of Object.entries<unknown>(options.functions ?? {})) {
    if (!id.startsWith(owner + ':') || typeof handler !== 'function') { throw new TypeError(`Invalid function handler '${id}' for '${owner}'`); }

    functions[id] = node => (item, context): ItemStack | undefined => {
      const result: unknown = handler(node, item, context);

      if (result === undefined || result instanceof ItemStack) { return result; }

      throw new TypeError(`Loot function '${id}' must return an ItemStack or undefined`);
    };
  }

  return { conditions, functions };
}

/** @internal Install the authored loot data under the owning runtime's lifecycle. */
export function installLoot(serialized?: string): Declaration<InstalledLoot> {
  return { install(runtime, lifetime): Installation<InstalledLoot> {
    const owner = runtime.id;
    const data = owned(serialized === undefined ? {} : JSON.parse(serialized), owner);
    const view = runtime.install(defineRegistry(registry, { entries: { [owner]: data } }));
    const deaths = new Map<string, { expires: number; context: LootContext; candidates?: DropRule[]; rules: Result<DropRule[]> }>();
    let pending = true;
    let publication = data;
    let bundles: PublishedLoot[] = [data];
    let local: PublishedLoot = {};
    let extensions: LootExtensions = {};
    const bySource = { entity_death: new RuleIndex(), entity_drop: new RuleIndex(), block_break: new RuleIndex(), entity_equipment: new RuleIndex() };
    const pendingSpawns = new Map<string, EntitySnapshot | { isBaby: boolean; initial: Set<string> }>();
    const breaks = new Map<string, { tick: number; permutation: BlockPermutation; components: LootContext['blockComponents'] }>();
    let discoveringEquipment = true;
    const declarations = new Set<{ local: PublishedLoot; handlers: LootExtensions }>();
    let active = (): boolean => false;
    let hasSteps = (data.tables ?? []).some(table => Array.isArray(table.steps) && table.steps.length > 0);
    const router = routeHandlers(runtime, lifetime, () => extensions, () => bundles);
    let localRoll = compileLoot(bundles, extensions, router);
    let scores = scoreReader(bundles);
    let components = componentReader(bundles);
    let reported = new Set<string>();

    function report(id: string, error: unknown): void {
      const message = `${id}: ${error instanceof Error ? error.message : String(error)}`;

      if (!reported.has(message)) { console.warn(`[bedrock-core loot] ${message}`); }

      reported.add(message);
    }

    function compileLocal(): void {
      const definitions = [...bundles, local];

      localRoll = compileLoot(definitions, extensions, router);
      scores = scoreReader(definitions);
      components = componentReader(definitions);
    }

    function updateHandlers(): void {
      const next: PublishedLoot = {};
      const handlers: LootExtensions = {};

      for (const declaration of declarations) {
        for (const kind of lootKinds) {
          if (declaration.local[kind]) { (next[kind] ??= []).push(...declaration.local[kind]); }
        }

        handlers.conditions = { ...handlers.conditions, ...declaration.handlers.conditions };
        handlers.functions = { ...handlers.functions, ...declaration.handlers.functions };
      }

      local = next;
      extensions = handlers;
      compileLocal();
      pending = true;
    }

    const service: InstalledLoot = {
      roll: (id, context = {}) => localRoll.roll(id, context),
      rollAsync: (id, context = {}) => localRoll.rollAsync(id, context),
      replace(definitions) {
        const next = owned(definitions, owner);

        view.set(owner, next);
        publication = next;
        pending = true;
      },
      configure(options, lifetime) {
        const additional = owned(options.local ?? {}, owner);

        for (const kind of lootKinds) {
          const ids = new Set(local[kind]?.map(entry => entry.id));

          if (additional[kind]?.some(entry => ids.has(entry.id))) { throw new TypeError(`Duplicate local loot definitions in '${kind}'`); }
        }

        const declaration = { local: additional, handlers: lootHandlers(owner, options) };

        declarations.add(declaration);
        lifetime.defer(() => { declarations.delete(declaration); updateHandlers(); });
        updateHandlers();
      },
    };

    runtime.provideService('core:loot', service);
    lifetime.defer(view.snapshot.subscribe(() => { pending = true; }));
    const die = world.afterEvents.entityDie.subscribe(onDeath);
    const drop = world.afterEvents.entityItemDrop?.subscribe(onDrop);
    const broken = world.afterEvents.playerBreakBlock.subscribe(onBreak);
    const breaking = world.beforeEvents.playerBreakBlock.subscribe(onBeforeBreak);
    const spawned = world.afterEvents.entitySpawn?.subscribe(onSpawn);

    lifetime.defer(() => {
      world.afterEvents.entityDie.unsubscribe(die);
      world.afterEvents.playerBreakBlock.unsubscribe(broken);
      world.beforeEvents.playerBreakBlock.unsubscribe(breaking);

      if (drop) { world.afterEvents.entityItemDrop.unsubscribe(drop); }

      if (spawned) { world.afterEvents.entitySpawn.unsubscribe(spawned); }
    });
    lifetime.defer(observeLoot({ owner, hasSteps: () => hasSteps, finish: (item, key, context) => localRoll.finish(item, key, context), report }));
    const capability = runtime.capabilities.define({
      id: 'core:loot', contract: 1, profile: 'loot-events-v2', implementation: '2.9.0',
      limits: { maxUnits: 1 },
      accept: { command: empty, checkpoint: empty, snapshot: empty, result: empty },
      worker(context) {
        active = (): boolean => context.isActive();

        return { command: (): null => null, checkpoint: (): null => null, snapshot: (): null => null, stop(): void {
          active = (): boolean => false;
        } };
      },
    });

    lifetime.defer(() => capability.stop());
    let assigning = false;
    const timer = system.runInterval(() => {
      if (pending) {
        pending = false;
        bundles = [publication, ...view.all().flatMap((entry) => {
          if (entry.stale || entry.id !== entry.provider || entry.provider === owner) { return []; }

          try { return [owned(entry.value, entry.provider)]; } catch (error) {
            report(entry.provider, error);

            return [];
          }
        })];
        compileLocal();
        hasSteps = bundles.some(bundle => (bundle.tables ?? []).some(table => table.id.startsWith(owner + ':') && Array.isArray(table.steps) && table.steps.length > 0));

        for (const index of Object.values(bySource)) { index.clear(); }

        const previous = reported;

        reported = new Set();

        const reportRule = (id: string, error: unknown): void => {
          const message = `${id}: ${error instanceof Error ? error.message : String(error)}`;

          if (!previous.has(message)) { report(id, error); } else { reported.add(message); }
        };

        for (const rule of compileLoot(bundles, extensions, router).rules(reportRule)) {
          bySource[rule.source].add(rule);
        }
      }

      const ready = capability.status.get() === 'ready' && !view.snapshot.get().providers.some(provider => provider.status === 'loading');
      const assignment = capability.assignments.get().find(value => value.unit === lootEventUnit);

      if (!assigning && ready && capability.isCoordinator && !assignment && Object.values(bySource).some(index => index.size > 0)) {
        assigning = true;
        const recover = capability.recoverable.get().some(assignment => assignment.unit === lootEventUnit);
        const operation = recover ? capability.recover(lootEventUnit, 'rebuild', null) : capability.create(lootEventUnit, null);

        void operation.catch((error: unknown) => { if (capability.isCoordinator) { report(lootEventUnit, error); } }).finally(() => { assigning = false; });
      }

      if (ready) {
        discoveringEquipment = false;

        if (pendingSpawns.size && (active() || !bySource.entity_equipment.size || (assignment && assignment.worker.addon !== owner))) {
          if (active()) {
            for (const [id, state] of pendingSpawns) {
              const entity = world.getEntity(id);

              if (!entity?.isValid) { continue; }

              const snapshot = 'initial' in state
                ? {
                    isBaby: state.isBaby, entityComponents: components.read('this', { hasComponent: id => state.initial.has(id) }, state.isBaby),
                  }
                : state;

              applyEquipment(entity, snapshot);
            }
          }

          pendingSpawns.clear();
        }
      }

      for (const [id, death] of deaths) { if (death.expires <= system.currentTick) { deaths.delete(id); } }

      for (const [key, capture] of breaks) { if (capture.tick < system.currentTick - 1) { breaks.delete(key); } }
    }, 5);

    lifetime.defer(() => { system.clearRun(timer); });

    function onSpawn({ entity, cause }: EntitySpawnAfterEvent): void {
      if (cause === EntityInitializationCause.Loaded || cause === EntityInitializationCause.Transformed || !entity?.isValid) { return; }

      const type = entity.typeId;

      if (type === 'minecraft:player' || type === 'minecraft:item' || (!discoveringEquipment && !bySource.entity_equipment.has(type))) { return; }

      if (!entity.getComponent('health')) { return; }

      if (active() && !pending && !discoveringEquipment) {
        pendingSpawns.delete(entity.id);
        applyEquipment(entity);
      } else if (discoveringEquipment || active() || !capability.assignments.get().some(value => value.unit === lootEventUnit)) {
        // Other packs can publish their selectors after this spawn. Preserve the active IDs until discovery completes.
        pendingSpawns.set(entity.id, discoveringEquipment
          ? { isBaby: entity.hasComponent('minecraft:is_baby'),
              initial: new Set(entity.getComponents().map(component => component.typeId)) }
          : entityState(entity, components));
      }
    }

    function applyEquipment(entity: Entity, state = entityState(entity, components)): void {
      const rules = bySource.entity_equipment.get(entity.typeId, state.entityComponents);

      if (!rules) { return; }

      const context = at(entityContext(entity, scores, state, components), entity.dimension, entity.location);

      observe(entity.typeId, () => each(rules, rule => next(rule.matches(context), (matched) => {
        if (matched && entity.isValid) { rule.equip?.(entity); }
      })));
    }

    function observe(id: string, operation: () => Result<void>): void {
      try {
        const result = operation();

        if (result instanceof Promise) { void result.catch((error) => { report(id, error); }); }
      } catch (error) { report(id, error); }
    }

    function onDeath({ deadEntity, damageSource }: EntityDieAfterEvent): void {
      if ((!hasSteps && ((!bySource.entity_death.has(deadEntity.typeId) && !bySource.entity_drop.has(deadEntity.typeId)) || !active())) || deaths.has(deadEntity.id)) { return; }

      try {
        const dimension = deadEntity.dimension;
        const location = deadEntity.location;
        const context = at(deathContext(deadEntity, damageSource, scores, components), dimension, location);
        const rules = bySource.entity_death.get(deadEntity.typeId, context.entityComponents);
        const enabled = active() && world.gameRules.doMobLoot;
        const matched = enabled ? matchEntityRules(rules ?? [], context, deadEntity.id + '/' + system.currentTick) : [];

        deaths.set(deadEntity.id, { context, rules: matched, candidates: rules, expires: system.currentTick + deathWindow });

        if (enabled) {
          observe(deadEntity.typeId, () => next(matched, (selected) => {
            if (world.gameRules.doMobLoot) { return spawnBonuses(dimension, location, selected, context); }
          }));
        }
      } catch (error) { report(deadEntity.typeId, error); }
    }

    function breakKey(player: string, block: Block): string {
      return `${player}/${block.dimension.id}/${block.x},${block.y},${block.z}`;
    }

    function onBeforeBreak({ block, player }: PlayerBreakBlockBeforeEvent): void {
      if (!components.needsBlock || !active() || !bySource.block_break.has(block.typeId)) { return; }

      const key = breakKey(player.id, block);

      breaks.set(key, { tick: system.currentTick, permutation: block.permutation, components: components.read('block', block) });
    }

    function onBreak({ block, brokenBlockPermutation, itemStackBeforeBreak, player }: PlayerBreakBlockAfterEvent): void {
      if (!active() || bySource.block_break.size === 0) { return; }

      const id = brokenBlockPermutation.type.id;

      if (!bySource.block_break.has(id) || !player?.isValid || !world.gameRules.doTileDrops || player.getGameMode() === GameMode.Creative) { return; }

      const states = brokenBlockPermutation.getAllStates();
      let blockComponents: LootContext['blockComponents'];

      if (components.needsBlock) {
        const key = breakKey(player.id, block);
        const capture = breaks.get(key);

        breaks.delete(key);

        if (capture && system.currentTick - capture.tick <= 1 && capture.permutation.matches(id, states)) { blockComponents = capture.components; }
      }

      const rules = bySource.block_break.get(id, blockComponents);

      if (!rules) { return; }

      const dimension = block.dimension;
      const location = block.center();
      const context = at({ block: id, blockStates: states, blockComponents, tool: itemStackBeforeBreak, entityComponents: components.read('this', player),
        entity: player.typeId, entityTags: player.getTags(), entityName: player.nameTag || undefined, entityScores: scores('this', player), ...components.values('this', player),
        dimension: dimension.id }, dimension, location);

      observe(id, () => each(rules, rule => next(rule.matches(context), ok => ok ? spawnBonuses(dimension, location, [rule], context) : undefined)));
    }

    function spawnBonuses(dimension: Dimension, location: Vector3, rules: DropRule[], context: LootContext): Result<void> {
      return each(rules, rule => next(rule.roll(context), (stacks) => {
        for (const stack of stacks.flatMap(materialize)) { dimension.spawnItem(stack, location); }
      }));
    }

    function onDrop({ entity, items }: EntityItemDropAfterEvent): void {
      if (!entity) { return; }

      const death = deaths.get(entity.id);

      if (death && !world.gameRules.doMobLoot) { return; }

      if (!death && (!entity.isValid || (!hasSteps && (!bySource.entity_drop.has(entity.typeId) || !active())))) { return; }

      const context = death?.context ?? at(entityContext(entity, scores, entityState(entity, components), components), entity.dimension, entity.location);
      const candidates = death ? death.candidates : bySource.entity_drop.get(entity.typeId, context.entityComponents);
      const shared = Boolean(candidates?.length);

      if (shared && !active() && capability.assignments.get().some(value => value.unit === lootEventUnit)) { return; }

      const rules = death?.rules ?? matchEntityRules(candidates ?? [], context, entity.id + '/' + system.currentTick + '/' + (items[0]?.id ?? ''));

      if (!death && active()) {
        const dimension = entity.dimension;
        const location = entity.location;

        observe(entity.typeId, () => next(rules, selected => spawnBonuses(dimension, location, selected, context)));
      }

      for (const item of items.map(item => item)) {
        try {
          if (!item.isValid) { continue; }

          const stack = item.getComponent('minecraft:item')?.itemStack;

          if (!stack) { continue; }

          const key = lootMark(stack);

          if ((key && !key.startsWith(owner + ':') && !(active() && shared)) || (!key && (!shared || !active()))) { continue; }

          // A pending bonus condition must not claim and respawn an unrelated vanilla item.
          if (!key && !candidates?.some(rule => rule.canModify(stack.typeId))) { continue; }

          deliverGround(item, stack, key, () => next(rules, (selected) => {
            if (!key) { return applyDropRules(stack, selected, context); }

            return next(localRoll.finish(stack, key, context), (finished) => {
              const output: ItemStack[] = [];

              return next(each(finished, value => next(applyDropRules(value, selected, context), (changed) => {
                output.push(...(changed ?? [value]));
              })), () => output);
            });
          }), report);
        } catch (error) { report(entity.typeId, error); }
      }
    }

    return { value: service };
  } };
}
