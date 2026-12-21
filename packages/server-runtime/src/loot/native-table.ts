import {
  EmptyLootItem, IsBabyCondition, KilledByPlayerCondition, LootItem, LootTableEntry, LootTableReference,
  LootingEnchantFunction, MatchToolCondition, RandomChanceCondition, RandomChanceWithLootingCondition, SetItemCountFunction,
  SetItemLoreFunction, SetItemNameFunction, type LootItemCondition, type LootItemFunction, type LootPoolEntry, type LootTable,
} from '@minecraft/server';
import type { LootRecord } from './contract';

function mapNative<T, U>(values: ArrayLike<T>, map: (value: T) => U): U[] {
  return Array.from({ length: values.length }, (_, index) => map(values[index]));
}

function range(value: { min: number; max: number }): { min: number; max: number } {
  return { min: value.min, max: value.max };
}

function toolBounds(value: { min: number; max: number }): { range_min?: number; range_max?: number } | undefined {
  const bounds = { ...(value.min > -0x80000000 && { range_min: value.min }), ...(value.max < 0x80000000 && { range_max: value.max }) };

  return Object.keys(bounds).length ? bounds : undefined;
}

function unsupported(kind: string, name: string, path: string): never {
  throw new TypeError(`native loot table '${path}' has unsupported ${kind} '${name}'`);
}

function condition(value: LootItemCondition, path: string): LootRecord {
  if (value instanceof KilledByPlayerCondition) { return { condition: 'killed_by_player' }; }

  if (value instanceof IsBabyCondition) { return { condition: 'is_baby' }; }

  if (value instanceof RandomChanceCondition) { return { condition: 'random_chance', chance: value.chance }; }

  if (value instanceof RandomChanceWithLootingCondition) {
    return { condition: 'random_chance_with_looting', chance: value.chance, looting_multiplier: value.lootingMultiplier };
  }

  if (value instanceof MatchToolCondition) {
    const count = toolBounds(value.count);
    const durability = toolBounds(value.durability);

    return { 'condition': 'match_tool', ...(value.itemName && { item: value.itemName }), ...(count && { count }), ...(durability && { durability }),
      'enchantments': mapNative(value.enchantments, enchantment => ({ enchantment: enchantment.enchantment, levels: toolBounds(enchantment.range) })),
      'minecraft:match_tool_filter_all': mapNative(value.itemTagsAll, tag => tag),
      'minecraft:match_tool_filter_any': mapNative(value.itemTagsAny, tag => tag),
      'minecraft:match_tool_filter_none': mapNative(value.itemTagsNone, tag => tag) };
  }

  return unsupported('condition', value.constructor.name, path);
}

function itemFunction(value: LootItemFunction, path: string): LootRecord {
  const conditions = mapNative(value.conditions, item => condition(item, path));

  if (value instanceof SetItemCountFunction) { return { function: 'set_count', count: range(value.count), conditions }; }

  if (value instanceof LootingEnchantFunction) { return { function: 'looting_enchant', count: range(value.count), conditions }; }

  if (value instanceof SetItemNameFunction) { return { function: 'set_name', name: value.name, conditions }; }

  if (value instanceof SetItemLoreFunction) { return { function: 'set_lore', lore: mapNative(value.lore, line => line), conditions }; }

  return unsupported('function', value.constructor.name, path);
}

function entry(value: LootPoolEntry, path: string): LootRecord {
  if (value.quality !== 0) { return unsupported('entry', 'quality', path); }

  const weight = value.weight;

  if (value instanceof LootItem) {
    if (!value.name) { return unsupported('entry', 'missing item', path); }

    return { type: 'item', name: value.name.id, weight, conditions: mapNative(value.conditions, item => condition(item, path)),
      functions: mapNative(value.functions, item => itemFunction(item, path)) };
  }

  if (value instanceof EmptyLootItem) { return { type: 'empty', weight }; }

  if (value instanceof LootTableReference) { return { type: 'loot_table', name: value.path, weight }; }

  if (value instanceof LootTableEntry) { return { type: 'loot_table', pools: readNativeLootPools(value.lootTable), weight }; }

  return unsupported('entry', value.constructor.name, path);
}

/** Project exposed fields of an active engine table into the contextual evaluator.
 * The Script API omits reference-entry gates and functions, set_count's add flag and looting_enchant's limit.
 * Use this projection for tables whose behavior is described by the exposed fields.
 */
export function readNativeLootPools(table: LootTable): LootRecord[] {
  return mapNative(table.pools, (pool) => {
    if (pool.tiers || pool.bonusRolls.min !== 0 || pool.bonusRolls.max !== 0) {
      return unsupported('pool', 'tiers or bonus rolls', table.path);
    }

    return { rolls: range(pool.rolls), conditions: mapNative(pool.conditions, item => condition(item, table.path)),
      entries: mapNative(pool.entries, item => entry(item, table.path)) };
  });
}
