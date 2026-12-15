import { BlockComponentTypes, EntityComponentTypes, ItemComponentTypes, type Entity, type EntityComponentReturnType, type ItemStack } from '@minecraft/server';
import { hasOwnKey, isRecord } from '../guards';
import { fields, lootId, record, someLootNode, type EntityValueComponent, type LootActor, type LootContext, type LootRecord, type PublishedLoot } from './data';
import { lootActor } from './scores';
import support from './support.json' with { type: 'json' };

type Subject = 'this' | 'attacker' | 'block';
type Kind = 'entity' | 'block' | 'item';
type Presence = Readonly<Record<string, boolean>>;
interface ComponentReader {
  readonly needsBlock: boolean;
  read(target: Subject, subject: { hasComponent(id: string): boolean }, isBaby?: boolean): Presence | undefined;
  values(target: LootActor, subject: {
    getComponent(id: EntityValueComponent): Pick<EntityComponentReturnType<EntityValueComponent>, 'value'> | undefined;
    getProperty: Entity['getProperty'];
  }): Partial<LootContext>;
}
const nativeIds = new Map<Kind, Set<string>>();

function componentId(kind: Kind, id: unknown): string {
  if (!lootId(id)) { throw new TypeError('expected a namespaced component ID'); }

  if (kind !== 'entity' && !id.startsWith('minecraft:')) { return id; }

  let ids = nativeIds.get(kind);

  if (!ids) {
    const types = kind === 'entity' ? EntityComponentTypes : kind === 'block' ? BlockComponentTypes : ItemComponentTypes;

    ids = new Set(Object.values(types));
    nativeIds.set(kind, ids);
  }

  if (!ids.has(id)) { throw new TypeError(`the Script API does not expose ${kind} component '${id}'`); }

  return id;
}

export function lootTarget(kind: 'block' | 'entity', input: unknown): string | { has_component: string } {
  if (lootId(input)) { return input; }

  const selector = record(input);

  fields(selector, ['has_component']);

  return { has_component: componentId(kind, selector.has_component) };
}

export function componentCondition(node: LootRecord, onItem: boolean) {
  fields(node, ['condition', 'target', 'component']);
  const target = node.target;

  if (target !== 'this' && target !== 'attacker' && target !== 'block' && target !== 'tool' && target !== 'item') {
    throw new TypeError('expected component target this, attacker, block, tool or item');
  }

  if (target === 'item' && !onItem) { throw new TypeError('component target \'item\' requires an item function'); }

  const id = componentId(target === 'this' || target === 'attacker' ? 'entity' : target === 'block' ? 'block' : 'item', node.component);

  return (context: LootContext, _random?: () => number, item?: ItemStack): boolean => {
    if (target === 'tool' || target === 'item') { return (target === 'tool' ? context.tool : item)?.hasComponent(id) ?? false; }

    const subject = target === 'this' ? context.entity : target === 'attacker' ? context.killer : context.block;
    const observed = target === 'this' ? context.entityComponents : target === 'attacker' ? context.killerComponents : context.blockComponents;
    const present = observed?.[id];

    if (typeof present === 'boolean') { return present; }

    if (!subject) { return false; }

    throw new TypeError(`component '${id}' was not captured for '${target}'`);
  };
}

export function entityValueCondition(node: LootRecord) {
  const component = node.condition === 'core:entity_component_value';
  const key = component ? 'component' : 'property';

  fields(node, ['condition', 'target', key, 'value']);
  const target = lootActor(node.target);
  const id = node[key];
  const value = node.value;

  if (!lootId(id)) { throw new TypeError('expected a namespaced ' + key + ' ID'); }

  if (component && !hasOwnKey(support.entityValueComponents, id)) { throw new TypeError('unsupported entity value component ' + id); }

  if (!Number.isFinite(value) && (component || (typeof value !== 'boolean' && typeof value !== 'string'))) { throw new TypeError('invalid ' + key + ' comparison value'); }

  return (context: LootContext): boolean => {
    const values: Readonly<Record<string, unknown>> | undefined = component
      ? (target === 'this' ? context.entityComponentValues : context.killerComponentValues)
      : (target === 'this' ? context.entityProperties : context.killerProperties);

    if (values && Object.hasOwn(values, id)) { return values[id] === value; }

    if (!(target === 'this' ? context.entity : context.killer)) { return false; }

    throw new TypeError(`${key} '${id}' was not captured for '${target}'`);
  };
}

function snapshot<Id extends string, T>(ids: ReadonlySet<Id>, read: (id: Id) => T | undefined): Partial<Record<Id, T | null>> | undefined {
  if (!ids.size) { return undefined; }

  const values: Partial<Record<Id, T | null>> = {};

  for (const id of ids) {
    try { values[id] = read(id) ?? null; } catch { /* An unreadable value must also fail a negated comparison. */ }
  }

  return values;
}

/** Snapshot only the IDs requested by published selectors, conditions and named predicates. */
export function componentReader(bundles: readonly PublishedLoot[]): ComponentReader {
  const requested = { this: new Set<string>(), attacker: new Set<string>(), block: new Set<string>() };
  const components = { this: new Set<EntityValueComponent>(), attacker: new Set<EntityValueComponent>() };
  const properties = { this: new Set<string>(), attacker: new Set<string>() };

  function request(target: Subject, id: unknown): void {
    try { requested[target].add(componentId(target === 'block' ? 'block' : 'entity', id)); } catch { /* The compiler diagnoses the definition. */ }
  }

  for (const bundle of bundles) {
    for (const { target } of bundle.modifiers ?? []) {
      if (!isRecord(target)) { continue; }

      if (target.source === 'block_break' && isRecord(target.block)) { request('block', target.block.has_component); }

      if (target.source !== 'block_break' && isRecord(target.entity)) { request('this', target.entity.has_component); }
    }

    for (const records of Object.values(bundle)) {
      someLootNode(records, (node) => {
        if (node.condition === 'killed_by_player_or_pets' || node.condition === 'minecraft:killed_by_player_or_pets') {
          request('attacker', 'minecraft:is_tamed');
        }

        if (node.condition === 'core:has_component' && (node.target === 'this' || node.target === 'attacker' || node.target === 'block')) {
          request(node.target, node.component);
        }

        if (node.target === 'this' || node.target === 'attacker') {
          if (node.condition === 'core:entity_component_value' && hasOwnKey(support.entityValueComponents, node.component)) { components[node.target].add(node.component); }

          if (node.condition === 'core:entity_property' && lootId(node.property)) { properties[node.target].add(node.property); }
        }

        return false;
      });
    }
  }

  return {
    needsBlock: requested.block.size > 0,
    values(target, entity): Partial<LootContext> {
      const componentValues = snapshot(components[target], id => entity.getComponent(id)?.value);
      const propertyValues = snapshot(properties[target], id => entity.getProperty(id));

      return target === 'this'
        ? { entityComponentValues: componentValues, entityProperties: propertyValues }
        : { killerComponentValues: componentValues, killerProperties: propertyValues };
    },
    read(target: Subject, subject: { hasComponent(id: string): boolean }, isBaby?: boolean): Presence | undefined {
      if (!requested[target].size) { return undefined; }

      const observed: Record<string, boolean> = {};

      for (const id of requested[target]) {
        try { observed[id] = id === 'minecraft:is_baby' && isBaby !== undefined ? isBaby : subject.hasComponent(id); } catch { /* Leave unavailable observations out so a negated test also fails closed. */ }
      }

      return observed;
    },
  };
}
