import { expect, it, vi } from 'vitest';
import { ItemStack } from '@minecraft/server';
import { applyDropRules, compileLoot, lootMark, matchEntityRules, recoverLootItem } from '../src/loot/compile';
import type { LootContext } from '../src/loot/data';
import { matchTool } from '../src/loot/tool';

vi.mock('@minecraft/server', () => {
  class Stack {
    readonly maxAmount = 64;
    nameTag?: string;
    lore: string[] = [];

    constructor(readonly typeId: string, public amount = 1) {}

    clone(): Stack {
      return Object.assign(new Stack(this.typeId, this.amount), { nameTag: this.nameTag, lore: [...this.lore] });
    }

    getLore(): string[] { return this.lore; }
    setLore(lines: string[]): void { this.lore = lines; }
  }

  return { ItemStack: Stack, ItemTypes: { get: (id: string): string => id } };
});

const target = { source: 'entity_death', entity: 'minecraft:zombie' };

it('resolves native equipment across addons and rejects missing, scripted or cyclic tables without disabling other rules', () => {
  const report = vi.fn();
  const equipment = { source: 'entity_equipment', entity: 'minecraft:skeleton', slot: 'slot.armor.head' };
  const modifiers = ['native', 'missing', 'scripted', 'cycle'].map(name => ({ id: 'hunter:' + name, target: equipment, table: 'gear:' + name }));
  const tables = [
    { id: 'gear:native', path: 'gear/helm', includes: ['shared/piece'] },
    { id: 'gear:scripted', path: 'gear/extended', includes: ['shared/extended'] },
    { id: 'gear:cycle', path: 'gear/cycle', includes: ['gear/cycle'] },
    { id: 'shared:piece', path: 'shared/piece', steps: [] },
    { id: 'shared:extended', path: 'shared/extended', steps: [{ key: 'step' }] },
  ];
  const compiled = compileLoot([{ modifiers }, { tables }]).rules(report);

  expect(compiled.map(rule => rule.id)).toEqual(['hunter:native']);
  expect(report).toHaveBeenCalledTimes(3);
  expect(report).toHaveBeenCalledWith('hunter:scripted', expect.objectContaining({ message: expect.stringContaining('script item delivery') }));
});

it('checks vanilla match_tool against the held stack before wear', () => {
  const enchantments = [{ type: { id: 'minecraft:fortune' }, level: 2 }];
  const tool = Object.assign(new ItemStack('minecraft:iron_pickaxe'), {
    hasTag: (tag: string): boolean => tag === 'minecraft:is_pickaxe',
    getComponent: (id: string) => id === 'durability'
      ? { maxDurability: 250, damage: 220 }
      : { getEnchantments: (): typeof enchantments => enchantments },
  });
  const predicate = { 'item': tool.typeId, 'count': 1, 'durability': { range_min: 31, range_max: 31 },
    'enchantments': [{ enchantment: 'fortune', levels: { range_min: 2 } }],
    'minecraft:match_tool_filter_any': ['minecraft:is_pickaxe'], 'minecraft:match_tool_filter_none': ['minecraft:is_axe'] };

  expect(matchTool(predicate)({ tool })).toBe(true);
  expect(matchTool(predicate)({})).toBe(false);
  expect(matchTool({ ...predicate, count: 3 })({ tool })).toBe(false);
  expect(matchTool({ ...predicate, durability: 30 })({ tool })).toBe(false);
  expect(matchTool({ ...predicate, enchantments: [{ enchantment: 'fortune', levels: 3 }] })({ tool })).toBe(false);
});

it('matches a mined block against its original state, breaker and tool and rejects native stack edits', () => {
  const report = vi.fn();
  const block = { source: 'block_break', block: 'minecraft:wheat' };
  const tool = new ItemStack('minecraft:shears');
  const [rule] = compileLoot([{ modifiers: [
    { id: 'farm:harvest', target: block, conditions: [
      { condition: 'core:block_state', state: 'growth', value: 7 }, { condition: 'core:entity_has_tag', tag: 'farmer' },
      { condition: 'core:not', term: { item: 'minecraft:shears', condition: 'minecraft:match_tool' } },
    ] },
    { id: 'farm:invalid', target: block, modify_drops: [] },
    { id: 'farm:chest', target: { source: 'container_open', table: 'farm:cache' } },
  ] }]).rules(report);

  const context = { blockStates: { growth: 7 }, entityTags: ['farmer'] };

  expect(rule.targetId).toBe('minecraft:wheat');
  expect(rule.matches(context)).toBe(true);
  expect(rule.matches({ ...context, tool })).toBe(false);
  expect(rule.matches({ ...context, blockStates: { growth: 6 } })).toBe(false);
  expect(rule.matches({ ...context, entityTags: [] })).toBe(false);
  expect(report).toHaveBeenCalledWith('farm:invalid', expect.objectContaining({ message: expect.stringContaining('bonus pools only') }));
  expect(report).toHaveBeenCalledWith('farm:chest', expect.objectContaining({ message: expect.stringContaining('container_open') }));
});

it('consumes native provenance once and preserves earned items when a transformation is unavailable', async () => {
  const key = 'guild:blade#1234567812345678/item/0';
  const input = new ItemStack('minecraft:iron_sword');

  input.setLore(['§0@bedrock-core/loot/' + key, 'Forged']);
  const compiled = compileLoot([{ tables: [{ id: 'guild:blade', path: 'guild/blade', steps: [
    { key, functions: [{ function: 'set_name', name: 'Captain' }] },
  ] }] }]);
  const [result] = await compiled.finish(input, key, {});

  expect(lootMark(input)).toBe(key);
  expect(lootMark(result)).toBeUndefined();
  expect(result.nameTag).toBe('Captain');
  expect(result.getLore()).toEqual(['Forged']);
  expect(recoverLootItem(input, key)[0].getLore()).toEqual(['Forged']);
  expect(recoverLootItem(input, key.replace('/item/', '/gate/'))).toEqual([]);
});

it('agrees on chance-gated entity modifiers in separate script realms', async () => {
  const data = [{ modifiers: [{ id: 'guild:chance', target, conditions: [{ condition: 'random_chance', chance: 0.5 }] }] }];

  const simulate = (): Promise<number[]> => {
    const rules = compileLoot(data).rules(() => {});

    return Promise.all(Array.from({ length: 32 }, async (_, tick) => (await matchEntityRules(rules, {}, 'entity/' + tick)).length));
  };

  const first = await simulate();

  expect(new Set(first).size).toBe(2);
  expect(await simulate()).toEqual(first);
});

it('composes ordered native drop changes and skips only rules with absent dependencies', () => {
  const report = vi.fn();
  const consumer = { modifiers: [
    { id: 'consumer:name', target, modify_drops: [{ match: { item: 'minecraft:bone' }, functions: [{ function: 'set_name', name: 'Trophy' }] }] },
    { id: 'consumer:replace', target, priority: 10, conditions: [{ condition: 'core:ref', name: 'provider:hunter' }],
      modify_drops: [{ match: { item: 'minecraft:rotten_flesh' }, functions: [{ function: 'core:ref', name: 'provider:replacement' }] }] },
  ] };
  const provider = {
    predicates: [{ id: 'provider:hunter', conditions: [{ condition: 'core:entity_has_tag', tag: 'hunter' }] }],
    item_modifiers: [{ id: 'provider:replacement', functions: [{ function: 'core:set_item', item: 'minecraft:bone' }] }],
  };
  const context = { entityTags: ['hunter'] };
  const native = new ItemStack('minecraft:rotten_flesh', 3);

  for (const catalogs of [[consumer, provider], [provider, consumer]]) {
    const rules = compileLoot(catalogs).rules(report).filter(rule => rule.matches(context));
    const output = applyDropRules(native, rules, context);

    expect(output).toMatchObject([{ typeId: 'minecraft:bone', amount: 3, nameTag: 'Trophy' }]);
  }

  expect(native.typeId).toBe('minecraft:rotten_flesh');
  expect(report).not.toHaveBeenCalled();
  expect(compileLoot([consumer]).rules(report).map(rule => rule.id)).toEqual(['consumer:name']);
  expect(report).toHaveBeenCalledWith('consumer:replace', expect.objectContaining({ message: expect.stringContaining('missing loot reference ') }));
});

it('continues with other entity modifiers when a remote item function fails', async () => {
  const item = 'minecraft:bone';
  const report = vi.fn();
  const modifiers = [
    { id: 'guild:a', priority: 2, target, modify_drops: [{ match: { item }, functions: [
      { function: 'set_lore', lore: ['incomplete'] }, { function: 'peer:missing' },
    ] }] },
    { id: 'guild:b', target, modify_drops: [{ match: { item }, functions: [{ function: 'set_name', name: 'Trophy' }] }] },
  ];
  const router = { condition: (): boolean => true, transform: async (): Promise<undefined> => { throw new Error('Provider stopped'); } };
  const rules = compileLoot([{ modifiers }], {}, router).rules(report);
  const output = await applyDropRules(new ItemStack(item), rules, {});

  expect(output?.[0].nameTag).toBe('Trophy');
  expect(output?.[0].getLore()).toEqual([]);
  expect(report).toHaveBeenCalledWith('guild:a', expect.objectContaining({ message: 'Provider stopped' }));
});

it('runs code-defined conditions and functions on explicit rolls and rejects recursive tables', () => {
  const compiled = compileLoot([{ tables: [
    { id: 'example:gift', pools: [{ rolls: 1, conditions: [{ condition: 'example:has_killer' }], entries: [
      { type: 'item', name: 'minecraft:emerald', functions: [{ function: 'example:name' }] },
    ] }] },
    { id: 'example:cycle', pools: [{ rolls: 1, entries: [{ type: 'loot_table', name: 'example:cycle' }] }] },
  ] }], {
    conditions: { 'example:has_killer': (): ((context: LootContext) => boolean) => context => context.killer !== undefined },
    functions: { 'example:name': (): ((item: ItemStack, context: LootContext) => ItemStack) => (item, context) => {
      item.nameTag = context.killer;

      return item;
    } },
  });

  expect(compiled.roll('example:gift', {})).toEqual([]);
  expect(compiled.roll('example:gift', { killer: 'minecraft:player' })).toMatchObject([{ typeId: 'minecraft:emerald', nameTag: 'minecraft:player' }]);
  expect(() => compiled.roll('example:cycle', {})).toThrow('cyclic loot reference tables/example:cycle');
});
