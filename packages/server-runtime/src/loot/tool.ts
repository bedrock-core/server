import { EnchantmentTypes, type ItemStack } from '@minecraft/server';
import { isRecord } from '../guards';
import { fields, type LootContext, type LootRecord } from './data';
import { integer } from './numbers';

type Bounds = (value: number) => boolean;

function bounds(input: unknown): Bounds {
  if (input === undefined) { return () => true; }

  if (typeof input === 'number' && Number.isInteger(input)) { return value => value === input; }

  if (!isRecord(input)) { throw new TypeError('match_tool expects an integer or a range'); }

  fields(input, ['range_min', 'range_max']);
  const min = input.range_min === undefined ? -Infinity : integer(input.range_min, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const max = input.range_max === undefined ? Infinity : integer(input.range_max, min, Number.MAX_SAFE_INTEGER);

  return value => value >= min && value <= max;
}

function stringList(input: unknown): string[] {
  if (input === undefined) { return []; }

  if (!Array.isArray(input) || !input.every((v: unknown): v is string => typeof v === 'string')) {
    throw new TypeError('match_tool expects a list of item tags');
  }

  return input;
}

export function matchItem(node: LootRecord): (item: ItemStack | undefined, amount?: number) => boolean {
  const name = node.item;
  const count = bounds(node.count);
  const durability = bounds(node.durability);
  const all = stringList(node['minecraft:match_tool_filter_all']);
  const any = stringList(node['minecraft:match_tool_filter_any']);
  const none = stringList(node['minecraft:match_tool_filter_none']);
  const enchants = node.enchantments ?? [];

  if (name !== undefined && typeof name !== 'string') { throw new TypeError('invalid match_tool item'); }

  if (!Array.isArray(enchants)) { throw new TypeError('invalid match_tool enchantments'); }

  const enchantments = enchants.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.enchantment !== 'string') { throw new TypeError('invalid match_tool enchantment'); }

    fields(entry, ['enchantment', 'levels']);

    return { id: entry.enchantment.replace(/^minecraft:/, ''), levels: bounds(entry.levels) };
  });

  return (item, amount): boolean => {
    if (!item || (name && item.typeId !== name) || !count(amount ?? item.amount)) { return false; }

    if (all.some(tag => !item.hasTag(tag)) || (any.length > 0 && !any.some(tag => item.hasTag(tag))) || none.some(tag => item.hasTag(tag))) { return false; }

    if (node.durability !== undefined) {
      const wear = item.getComponent('durability');

      if (!durability(wear ? wear.maxDurability - wear.damage + 1 : 1)) { return false; }
    }

    if (enchantments.length === 0) { return true; }

    const applied = item.getComponent('enchantable')?.getEnchantments() ?? [];

    return enchantments.every(({ id, levels }) => applied.some(enchant =>
      enchant.type.id.replace(/^minecraft:/, '') === id && levels(enchant.level)));
  };
}

/** Match the captured tool before a break or an explicit native roll can change it. */
export function matchTool(node: LootRecord): (context: LootContext) => boolean {
  const matches = matchItem(node);

  return ({ tool }) => matches(tool);
}

export function toolLevel(id: string): (tool?: ItemStack) => number {
  const enchantment = EnchantmentTypes.get(id);

  if (!enchantment) { throw new TypeError(`unknown loot enchantment '${id}'`); }

  return tool => tool?.getComponent('enchantable')?.getEnchantment(enchantment)?.level ?? 0;
}
