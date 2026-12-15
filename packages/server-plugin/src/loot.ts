import type { EntityDocument } from '@bedrock-core/bedrock-types';
import type { LootKind, NativeLootPlan, PublishedLoot } from '@bedrock-core/server-runtime/loot/contract';
import { lootPublisher, type LootSupport } from './support.ts';
import { checkComponent, checkScriptConditions, checkScriptFunctions, hasLootExtensions, includedLootPaths,
  nativeLootConditions, object, prepareExplicitToolTables, projectLootTable, scriptEntries, usesNativeAlternatives,
  type LootObject } from './loot-table.ts';

export { object } from './loot-table.ts';

const lootFolders = {
  modifiers: 'modifiers',
  predicates: 'predicates',
  item_modifiers: 'item_modifiers',
} satisfies { [Kind in Exclude<LootKind, 'tables'>]: Kind };

function checkHandlers(value: LootObject, owner: string, required: ReadonlySet<string>, label: string, support: LootSupport): void {
  support.someLootNode(value, (node) => {
    const handler = node.condition ?? node.function;

    if (typeof handler === 'string' && handler.includes(':')) {
      const provider = handler.split(':')[0];

      if (provider !== owner && provider !== 'core' && provider !== 'minecraft' && !required.has(provider)) {
        throw new Error(`${label}: loot handler '${handler}' requires '${provider}' in the manifest dependencies of '${owner}'.`);
      }
    }

    return false;
  });
}

/** Provide a native inventory for cross-pack calls to loot handlers. */
export function lootTransfer(identifier: string, slots: number): LootObject {
  return {
    'format_version': '1.21.0',
    'minecraft:entity': {
      description: { identifier, is_spawnable: false, is_summonable: true },
      component_groups: { 'core:expire': { 'minecraft:instant_despawn': {} } },
      components: {
        'minecraft:inventory': { inventory_size: slots, container_type: 'inventory', private: true },
        'minecraft:collision_box': { width: 0, height: 0 }, 'minecraft:physics': { has_gravity: false, has_collision: false },
        'minecraft:damage_sensor': { triggers: [{ cause: 'all', deals_damage: false }] },
        'minecraft:transient': {}, 'minecraft:timer': { time: 60, looping: false, time_down_event: { event: 'core:expire', target: 'self' } },
      },
      events: { 'core:expire': { add: { component_groups: ['core:expire'] } } },
    },
  } satisfies EntityDocument;
}

interface LootDocument {
  path: string;
  value: LootObject;
}

interface CompiledLoot {
  replacements: LootDocument[];
  privateDocuments: string[];
  fragments: LootDocument[];
  serialized: string;
}

/** Project authored and generated loot documents into native files and private runtime data. */
export function compileLoot(packId: string, namespace: string | undefined, documents: readonly LootDocument[],
  required: ReadonlySet<string>, support?: LootSupport): CompiledLoot | undefined {
  const data: PublishedLoot = {};
  const ids = new Set<string>();
  const fragments: Parameters<typeof scriptEntries>[3] = [];
  const tables: Parameters<typeof prepareExplicitToolTables>[0] = new Map();
  const replacements: LootDocument[] = [];
  const privateDocuments: string[] = [];
  const nativeFragments: LootDocument[] = [];

  for (const document of documents) {
    const relative = document.path.slice('loot_tables/'.length);
    const folder = Object.values(lootFolders).find(name => relative.startsWith(name + '/'));
    const category = folder ?? 'tables';
    const label = `Pack ${packId} ${document.path}`;
    const value = document.value;
    const scriptedAlternatives = support !== undefined && namespace !== undefined && !usesNativeAlternatives(value);
    const extended = category !== 'tables' || value.id !== undefined || hasLootExtensions(value, scriptedAlternatives);

    if (!support || !namespace) {
      if (extended) {
        throw new Error(`${label}: extended loot requires a scripted pack with a manifest namespace and ${lootPublisher}.`);
      }

      continue;
    }

    const tablePath = relative.slice(0, -5);
    const id = value.id ?? (category === 'tables' ? namespace + ':' + tablePath : undefined);

    if (!support.lootId(id) || !id.startsWith(namespace + ':') || namespace === 'minecraft') {
      if (!extended) {
        continue;
      }

      throw new Error(`${label}: expected a namespaced loot ID in the owning manifest namespace`);
    }

    const key = category + '/' + id;

    checkHandlers(value, namespace, required, label, support);

    if (ids.has(key)) {
      throw new Error(`${label}: duplicate ${category} ID '${id}'`);
    }

    ids.add(key);
    let record: NonNullable<PublishedLoot[LootKind]>[number] = { ...value, id };

    if (category === 'tables') {
      const projected = extended ? projectLootTable(value, id, tablePath, label, fragments, support) : undefined;
      const native = nativeLootConditions(projected?.native ?? value);

      if (native !== value) {
        replacements.push({ path: document.path, value: native });
      }

      const plan: NativeLootPlan = projected?.plan ?? { id, path: tablePath, steps: [] };
      const includes = includedLootPaths(value);

      if (includes.length) {
        plan.includes = includes;
      }

      tables.set(tablePath, { id, document: value, record: plan, label });
      record = plan;
    } else {
      if (category !== 'modifiers') {
        checkScriptConditions(value.conditions, label, support, category === 'predicates');
      }

      if (category === 'item_modifiers') {
        checkScriptFunctions(value.functions, label, support);
      }

      if (category === 'modifiers') {
        const target = value.target;
        const source = object(target) ? target.source : undefined;
        const field = Object.entries(support.lootModifierTargets).find(([name]) => name === source)?.[1];

        if (!object(target) || !field) {
          throw new Error(`${label}: unsupported loot source '${source}'. Expected one of ${Object.keys(support.lootModifierTargets).join(', ')}.`);
        }

        const policy = source === 'block_break' ? support : { ...support, conditions: { ...support.conditions, ...support.entityConditions } };
        const selected = target[field];

        if (object(selected) && 'has_component' in selected && Object.keys(selected).length === 1) {
          checkComponent(field === 'entity' ? 'this' : 'block', selected.has_component, label, policy);
        } else if (!support.lootId(selected)) {
          throw new Error(`${label}: target.${field} requires a namespaced ID or { has_component: component ID }.`);
        }

        checkScriptConditions(value.conditions, label, policy);

        if (source === 'entity_equipment') {
          if (target.entity === 'minecraft:player'
            || (target.item !== undefined && !support.lootId(target.item))) {
            throw new Error(`${label}: entity_equipment requires a mob target and an optional namespaced item to replace.`);
          }

          if (typeof target.slot !== 'string' || !Object.hasOwn(support.equipmentSlots, target.slot)
            || !support.lootId(value.table)
            || value.pools !== undefined || value.modify_drops !== undefined) {
            throw new Error(`${label}: entity_equipment requires an equipment slot and the public ID of a native gear table. Put loot pools in that table.`);
          }
        }

        if (source === 'block_break' && value.modify_drops !== undefined) {
          throw new Error(`${label}: block_break supports bonus pools only. Bedrock does not expose the dropped stacks.`);
        }

        if (Array.isArray(value.modify_drops)) {
          for (const change of value.modify_drops) {
            if (!object(change)) { throw new Error(`${label}: expected a drop modification object.`); }

            checkScriptConditions(change.conditions, label, policy);
            checkScriptFunctions(change.functions, label, policy);
          }
        }

        if (Array.isArray(value.pools)) {
          record = { ...record, pools: value.pools.map((pool) => {
            if (!object(pool) || !Array.isArray(pool.entries) || !pool.entries.every(object)) {
              throw new Error(`${label}: expected a pool with loot entries.`);
            }

            checkScriptConditions(pool.conditions, label, policy);

            return { ...pool, entries: scriptEntries(pool.entries, namespace, label, fragments, policy) };
          }) };
        }
      }

      privateDocuments.push(document.path);
    }

    (data[category] ??= []).push(record);
  }

  if (!ids.size || !namespace || !support) {
    return undefined;
  }

  prepareExplicitToolTables(tables, namespace, fragments, support);

  for (const fragment of new Map(fragments.map(fragment => [fragment.id, fragment])).values()) {
    if (ids.has('tables/' + fragment.id)) {
      throw new Error(`Pack ${packId}: generated table ID conflicts with '${fragment.id}'`);
    }

    nativeFragments.push({ path: 'loot_tables/' + fragment.path + '.json', value: nativeLootConditions(fragment.document) });
    (data.tables ??= []).push({ id: fragment.id, path: fragment.path, steps: fragment.steps ?? [] });
  }

  return { replacements, privateDocuments, fragments: nativeFragments, serialized: JSON.stringify(data) };
}
