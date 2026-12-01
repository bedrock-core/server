import { BlockComponentTypes, EntityComponentTypes, ItemComponentTypes, type ItemStack } from '@minecraft/server';
import { isRecord } from '../guards';
import { fields, lootId, record, someLootNode, type LootContext, type LootRecord, type PublishedLoot } from './data';

type Subject = 'this' | 'attacker' | 'block';
type Kind = 'entity' | 'block' | 'item';
type Presence = Readonly<Record<string, boolean>>;
interface ComponentReader {
  readonly needsBlock: boolean;
  read(target: Subject, subject: { hasComponent(id: string): boolean }, isBaby?: boolean): Presence | undefined;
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

/** Snapshot only the IDs requested by published selectors, conditions and named predicates. */
export function componentReader(bundles: readonly PublishedLoot[]): ComponentReader {
  const requested = { this: new Set<string>(), attacker: new Set<string>(), block: new Set<string>() };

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
        if (node.condition === 'core:has_component' && (node.target === 'this' || node.target === 'attacker' || node.target === 'block')) {
          request(node.target, node.component);
        }

        return false;
      });
    }
  }

  return {
    needsBlock: requested.block.size > 0,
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
