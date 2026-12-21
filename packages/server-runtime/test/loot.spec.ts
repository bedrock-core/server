import { expect, it, vi } from 'vitest';
import { ItemStack, type RawMessage } from '@minecraft/server';
import { applyDropRules, compileLoot, lootMark, matchEntityRules, recoverLootItem } from '../src/loot/compile';
import type { LootContext, LootRecord } from '../src/loot/data';
import { matchTool } from '../src/loot/tool';
import { bonusFormula } from '../src/loot/numbers';
import { componentReader } from '../src/loot/components';
import { RuleIndex } from '../src/loot/rule-index';
import { nativeLootTablePath, publishNativeLootReferences } from '../src/loot/contract';

const nativeLoot = vi.hoisted(() => {
  class NativeNode {
    constructor(fields: Record<string, unknown> = {}) { Object.assign(this, fields); }
  }
  const classes = { LootItem: class extends NativeNode {}, LootTableReference: class extends NativeNode {},
    LootTableEntry: class extends NativeNode {}, EmptyLootItem: class extends NativeNode {},
    KilledByPlayerCondition: class extends NativeNode {}, IsBabyCondition: class extends NativeNode {},
    RandomChanceCondition: class extends NativeNode {}, RandomChanceWithLootingCondition: class extends NativeNode {},
    MatchToolCondition: class extends NativeNode {},
    LootingEnchantFunction: class extends NativeNode {}, SetItemCountFunction: class extends NativeNode {},
    SetItemNameFunction: class extends NativeNode {}, SetItemLoreFunction: class extends NativeNode {} };
  const tables = new Map<string, unknown>();
  const lookup = vi.fn((path: string) => tables.get(path));
  const generate = vi.fn();

  return { classes, tables, lookup, generate };
});

vi.mock('@minecraft/server', () => {
  class Stack {
    readonly maxAmount = 64;
    nameTag?: string;
    lore: (string | RawMessage)[] = [];

    constructor(readonly typeId: string, public amount = 1) {}

    clone(): Stack {
      return Object.assign(new Stack(this.typeId, this.amount), { nameTag: this.nameTag, lore: [...this.lore] });
    }

    isStackableWith(other: Stack): boolean {
      return this.typeId === other.typeId && this.nameTag === other.nameTag && JSON.stringify(this.lore) === JSON.stringify(other.lore);
    }

    getComponent(): undefined { return undefined; }
    hasComponent(id: string): boolean {
      return (this.typeId === 'test:focus' && id === 'other:mark') || (this.typeId === 'minecraft:iron_pickaxe' && id === 'minecraft:durability');
    }

    getCanDestroy(): string[] { return []; }
    getCanPlaceOn(): string[] { return []; }
    getLore(): string[] { return this.lore.map(line => typeof line === 'string' ? line : JSON.stringify({ rawtext: [line] }) + '\n'); }
    getRawLore(): RawMessage[] { return this.lore.map(line => typeof line === 'string' ? { text: line } : line); }
    setLore(lines: (string | RawMessage)[]): void { this.lore = lines; }
  }

  return { ItemStack: Stack, ItemTypes: { get: (id: string): string => id }, TicksPerDay: 24000,
    EntityComponentTypes: { Health: 'minecraft:health', IsBaby: 'minecraft:is_baby', IsTamed: 'minecraft:is_tamed' },
    ItemComponentTypes: { Durability: 'minecraft:durability' }, BlockComponentTypes: { Inventory: 'minecraft:inventory' },
    EnchantmentTypes: { get: (id: string): { id: string } | undefined => ['minecraft:fortune', 'minecraft:looting'].includes(id) ? { id } : undefined },
    ...nativeLoot.classes, world: { getDay: (): number => 3, getTimeOfDay: (): number => 13000,
      getLootTableManager: (): { getLootTable: typeof nativeLoot.lookup; generateLootFromTable: typeof nativeLoot.generate } =>
        ({ getLootTable: nativeLoot.lookup, generateLootFromTable: nativeLoot.generate }) } };
});

const target = { source: 'entity_death', entity: 'minecraft:zombie' };

it('snapshots requested entity values per actor and distinguishes absence, false, zero and unreadable values', () => {
  const variant = { condition: 'core:entity_component_value', target: 'this', component: 'minecraft:variant', value: 0 };
  const boolean = { condition: 'core:entity_property', target: 'attacker', property: 'test:active', value: false };
  const missing = { ...boolean, property: 'test:missing' };
  const unreadable = { ...boolean, property: 'test:broken' };
  const negated = (term: LootRecord): LootRecord => ({ condition: 'core:not', term });
  const data = { predicates: [{ id: 'a:zero', conditions: [variant] }], modifiers: [
    { id: 'a:valid', target, conditions: [{ condition: 'core:ref', name: 'a:zero' }, boolean, negated(missing), { condition: 'core:entity_name', target: 'this', name: 'Toast' }] },
    { id: 'a:failed', target, conditions: [negated(unreadable)] },
    { id: 'a:invalid', target, conditions: [{ ...variant, component: 'minecraft:health' }] },
  ] };
  const getComponent = vi.fn(() => ({ value: 0 }));
  const getProperty = vi.fn((id: string) => {
    if (id === 'test:broken') { throw new Error('unreadable'); }

    return id === 'test:active' ? false : undefined;
  });
  const entity = { getComponent, getProperty };
  const reader = componentReader([data]);
  const context = { entity: 'a:mob', killer: 'minecraft:player', entityName: 'Toast', ...reader.values('this', entity), ...reader.values('attacker', entity) };
  const report = vi.fn();
  const [failed, valid] = compileLoot([data]).rules(report);

  expect(getComponent).toHaveBeenCalledTimes(1);
  expect(getProperty.mock.calls.flat()).toEqual(['test:active', 'test:missing', 'test:broken']);
  expect(context.killerProperties).toEqual({ 'test:active': false, 'test:missing': null });
  expect(valid.matches(context)).toBe(true);
  expect(valid.matches({ ...context, entityName: 'toast' })).toBe(false);
  expect(failed.matches(context)).toBe(false);
  expect(report.mock.calls.map(call => call[0])).toEqual(['a:invalid', 'a:failed']);
});

it('expands alternatives in order and selects weights across group children', async () => {
  const item = (name: string, weight = 1): LootRecord => ({ type: 'item', name: 'test:' + name, weight });
  const fallback = item('fallback');
  const condition = { condition: 'test:gate' };
  const check = vi.fn(async () => true);
  const roll = (children: LootRecord[], type = 'alternatives'): Promise<ItemStack[]> => compileLoot([{ tables: [{ id: 'test:reward', pools: [{ entries: [
    { type, children: [...children, fallback] },
  ] }] }] }], { conditions: { 'test:gate': () => check } }).rollAsync('test:reward', { entityName: 'Winner' });
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.75);

  try {
    expect(await roll([{ type: 'empty', conditions: [condition] }, { ...fallback, conditions: [condition] }])).toEqual([]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(await roll([{ type: 'core:group', children: [item('small'), item('large', 3)] }])).toMatchObject([{ typeId: 'test:large' }]);
    expect(await roll([{ type: 'core:group', children: [] }])).toEqual([]);
    expect(await roll([item('zero', 0)])).toEqual([]);
    expect(await roll([{ type: 'core:group', children: [{ ...item('absent'), conditions: [{ condition: 'core:any_of', terms: [] }] }] }]))
      .toMatchObject([{ typeId: 'test:fallback' }]);
    expect(await roll([{ type: 'alternatives', children: [{ ...item('absent'), conditions: [{ condition: 'core:any_of', terms: [] }] }] }]))
      .toMatchObject([{ typeId: 'test:fallback' }]);
    expect(await roll([{ ...item('winner'), type: 'minecraft:item', functions: [{ function: 'core:copy_name', source: 'this' }] }], 'minecraft:alternatives'))
      .toMatchObject([{ typeId: 'test:winner', nameTag: 'Winner' }]);
    expect(await roll([item('winner')], 'core:alternatives')).toMatchObject([{ typeId: 'test:winner' }]);
  } finally { random.mockRestore(); }
});

it('merges matching component and type rules in priority and ID order across publishers', () => {
  const rule = (id: string, priority: number, entity: string | { has_component: string }): LootRecord & { id: string } => ({ id, priority, target: { ...target, entity } });
  const baby = { has_component: 'minecraft:is_baby' };
  const health = { has_component: 'minecraft:health' };
  const index = new RuleIndex();

  for (const entry of compileLoot([
    { modifiers: [rule('a:baby', 4, baby), rule('a:living', 0, health)] },
    { modifiers: [rule('b:exact', 4, 'minecraft:zombie'), rule('b:first', 9, health)] },
  ]).rules((_, error) => { throw error; })) { index.add(entry); }

  const both = { 'minecraft:is_baby': true, 'minecraft:health': true };

  expect(index.get('minecraft:zombie', both)?.map(value => value.id)).toEqual(['b:first', 'a:baby', 'b:exact', 'a:living']);
  expect(index.get('other:hatchling', both)?.map(value => value.id)).toEqual(['b:first', 'a:baby', 'a:living']);
  expect(index.get('other:adult', { ...both, 'minecraft:is_baby': false })?.map(value => value.id)).toEqual(['b:first', 'a:living']);
  expect(index.get('minecraft:zombie')?.map(value => value.id)).toEqual(['b:exact']);
});

it('reads each requested event component once and excludes handler payloads, other subjects and unsupported entity filters', () => {
  const component = (target: string, component: string): LootRecord => ({ condition: 'core:has_component', target, component });
  const read = componentReader([{ modifiers: [{ id: 'a:rule', target: { source: 'block_break', block: { has_component: 'other:charged' } },
    conditions: [component('this', 'minecraft:health'), component('block', 'other:charged'), component('attacker', 'minecraft:damage_sensor'),
      { condition: 'a:opaque', data: component('this', 'minecraft:is_baby') }] }],
  predicates: [{ id: 'a:is_baby', conditions: [{ condition: 'core:not', term: component('attacker', 'minecraft:is_baby') }] }] }]);
  const subject = { hasComponent: vi.fn((id: string) => id !== 'other:charged') };

  expect(read.read('this', subject)).toEqual({ 'minecraft:health': true });
  expect(read.read('attacker', subject)).toEqual({ 'minecraft:is_baby': true });
  expect(read.read('block', subject)).toEqual({ 'other:charged': false });
  expect(subject.hasComponent.mock.calls.flat()).toEqual(['minecraft:health', 'minecraft:is_baby', 'other:charged']);
});

it('rejects inaccessible and uncaptured components under negation and accepts observed absence', () => {
  const check = (component: string): LootRecord => ({ condition: 'core:not', term: { condition: 'core:has_component', target: 'this', component } });
  const report = vi.fn();
  const [valid] = compileLoot([{ modifiers: [
    { id: 't:bad', target, conditions: [check('minecraft:behavior.panic')] },
    { id: 't:bad_selector', target: { ...target, entity: { has_component: 'other:custom' } } },
    { id: 't:valid', target, conditions: [check('minecraft:is_baby')] },
  ] }]).rules(report);

  expect(report.mock.calls.map(call => call[0])).toEqual(['t:bad', 't:bad_selector']);
  expect(valid.matches({ entity: 't:mob' })).toBe(false);
  expect(String(report.mock.calls.at(-1)?.[1])).toContain('was not captured');
  expect(valid.matches({ entity: 't:mob', entityComponents: { 'minecraft:is_baby': false } })).toBe(true);
});

it('evaluates a named item predicate on the current stack after replacement and rejects it in entry selection', () => {
  const mark = { condition: 'core:has_component', target: 'item', component: 'other:mark' };
  const ref = { condition: 'core:ref', name: 'test:marked' };
  const entry = { type: 'item', name: 'minecraft:stick', functions: [
    { function: 'core:discard', conditions: [ref] }, { function: 'core:set_item', item: 'test:focus' },
    { function: 'set_name', name: 'Marked', conditions: [ref, { condition: 'core:has_component', target: 'tool', component: 'minecraft:durability' }] },
  ] };
  const compiled = compileLoot([{ predicates: [{ id: 'test:marked', conditions: [{ condition: 'core:any_of', terms: [mark] }] }],
    tables: [{ id: 'test:reward', pools: [{ entries: [entry] }] }, { id: 'test:invalid', pools: [{ entries: [{ ...entry, conditions: [ref] }] }] }] }]);

  expect(compiled.roll('test:reward', { tool: new ItemStack('minecraft:iron_pickaxe') })[0].nameTag).toBe('Marked');
  expect(compiled.roll('test:reward', {})[0].nameTag).toBeUndefined();
  expect(() => compiled.roll('test:invalid', {})).toThrow('target \'item\' requires an item function');
});

it('migrates the selected item data onto every replacement stack and preserves the original item', async () => {
  const source = new ItemStack('minecraft:emerald', 2);
  const replace = (item: string): ReturnType<typeof compileLoot> => compileLoot([{ modifiers: [{ id: 'test:replace', target,
    modify_drops: [{ match: { item: source.typeId }, functions: [{ function: 'set_count', count: 80 }, { function: 'core:set_item', item }] }],
  }] }]);
  const report = vi.fn();

  source.nameTag = 'Guild reward';
  source.setLore(['Issued', { translate: 'item.apple.name' }]);

  for (const id of ['minecraft:lapis_lazuli', source.typeId]) {
    const output = await applyDropRules(source, replace(id).rules(report), {});

    expect(output?.map(item => [item.typeId, item.amount, item.nameTag, item.getLore(), item.getRawLore()])).toEqual(
      [64, 16].map(amount => [id, amount, 'Guild reward', source.getLore(), source.getRawLore()]));
  }

  expect(source.amount).toBe(2);
  expect(report).not.toHaveBeenCalled();
});

it('uses the captured tool level for chance tables and distinguishes an empty hand from an unenchanted tool for bonuses', () => {
  const tool = Object.assign(new ItemStack('minecraft:iron_pickaxe'), {
    getComponent: () => ({ getEnchantment: (): { level: number } => ({ level: 3 }) }),
  });
  const report = vi.fn();
  const enchantment = 'minecraft:fortune';
  const [rule] = compileLoot([{ modifiers: [{ id: 'test:bonus', target,
    conditions: [{ condition: 'core:table_bonus', enchantment, chances: [0.25, 0.75] }],
    pools: [{ entries: [{ type: 'item', name: 'minecraft:emerald', functions: [
      { function: 'core:apply_bonus', enchantment, formula: 'minecraft:binomial_with_bonus_count', parameters: { extra: 2, probability: 1 } },
    ] }] }],
  }] }]).rules(report);

  expect(rule.matches({}, () => 0.24)).toBe(true);
  expect(rule.matches({}, () => 0.25)).toBe(false);
  expect(rule.matches({ tool }, () => 0.74)).toBe(true);
  expect(rule.matches({ tool }, () => 0.75)).toBe(false);
  expect(rule.roll({})).toMatchObject([{ amount: 1 }]);
  expect(rule.roll({ tool })).toMatchObject([{ amount: 6 }]);
  const plain = Object.assign(new ItemStack('minecraft:stick'), { getComponent: () => undefined });

  expect(rule.roll({ tool: plain })).toMatchObject([{ amount: 3 }]);
  expect(report).not.toHaveBeenCalled();
});

it('computes ore, uniform and binomial bonuses with the selected starting count', () => {
  const random = vi.spyOn(Math, 'random');
  const ore = bonusFormula('minecraft:ore_drops', undefined);
  const uniform = bonusFormula('minecraft:uniform_bonus_count', { bonusMultiplier: 2 });
  const binomial = bonusFormula('minecraft:binomial_with_bonus_count', { extra: 1, probability: 0.5 });

  try {
    random.mockReturnValue(0);
    expect(ore(3, 2)).toBe(3);
    expect(uniform(3, 2)).toBe(3);
    expect(binomial(3, 2)).toBe(6);
    random.mockReturnValue(0.999);
    expect(ore(3, 2)).toBe(9);
    expect(uniform(3, 2)).toBe(7);
    expect(binomial(3, 2)).toBe(3);
  } finally { random.mockRestore(); }
});

it('checks the selected output and its logical count before splitting physical stacks', async () => {
  const item = 'minecraft:emerald';
  const input = new ItemStack(item);
  const compiled = compileLoot([{ modifiers: [{ id: 'test:filter', target, modify_drops: [{ match: { item }, functions: [
    { function: 'set_count', count: 100 }, { function: 'core:limit_count', limit: { max: 80 } },
    { function: 'core:filtered', item_filter: { item, count: 80 }, on_pass: [
      { function: 'core:filtered', item_filter: { item: 'minecraft:stick' }, on_pass: { function: 'core:discard' },
        on_fail: { function: 'core:copy_name', source: 'attacker' } },
    ], on_fail: { function: 'core:discard' } },
  ] }] }] }]);
  const result = await applyDropRules(input, compiled.rules((_, error) => { throw error; }), { tool: new ItemStack('minecraft:stick'), killerName: 'Scout' });

  expect(result?.map(stack => [stack.amount, stack.nameTag])).toEqual([[64, 'Scout'], [16, 'Scout']]);
  expect(input.nameTag).toBeUndefined();
  expect(input.amount).toBe(1);
});

it('matches inclusive clock and actor score bounds while distinguishing absent scores from zero', () => {
  const report = vi.fn();
  const [rule] = compileLoot([{ modifiers: [{ id: 'test:scores', target, conditions: [
    { condition: 'core:time_check', clock: 'minecraft:overworld', period: 24000, value: 13000 },
    { condition: 'core:time_check', value: { min: 85000, max: 85000 } },
    { condition: 'core:entity_scores', entity: 'attacker', scores: { rank: { max: 0 }, hunts: { min: 3 } } },
  ] }] }]).rules(report);
  const context = { killer: 'minecraft:player', entityScores: { rank: 0, hunts: 4 } };

  expect(rule.matches(context)).toBe(false);
  expect(rule.matches({ ...context, killerScores: { hunts: 4 } })).toBe(false);
  expect(rule.matches({ ...context, killerScores: { rank: 0, hunts: 2 } })).toBe(false);
  expect(rule.matches({ ...context, killerScores: { rank: 0, hunts: 3 } })).toBe(true);
  expect(report).not.toHaveBeenCalled();
});

it('clamps integer limits to the quantity model and respects explicit callback replacements', async () => {
  const original = new ItemStack('minecraft:emerald', 2);
  const limits = [0, { min: 70 }, { min: 300 }, { max: 500 }];
  const rules = compileLoot([{ modifiers: limits.map((limit, index) => ({
    id: 'test:clamp' + index, target, modify_drops: [{ match: { item: original.typeId }, functions: [{ function: 'core:limit_count', limit }] }],
  })) }]).rules((_, error) => { throw error; });

  expect(await applyDropRules(original, [rules[0]], {})).toEqual([]);
  expect((await applyDropRules(original, [rules[1]], {}))?.map(item => item.amount)).toEqual([64, 6]);
  expect((await applyDropRules(original, [rules[2]], {}))?.map(item => item.amount)).toEqual([64, 64, 64, 63]);
  expect(await applyDropRules(original, [rules[3]], {})).toBeUndefined();
  const replaced = compileLoot([{ tables: [{ id: 'test:reward', pools: [{ entries: [{ type: 'item', name: original.typeId,
    functions: [{ function: 'set_count', count: 100 }, { function: 'test:replace' }] }] }] }] }], {
    functions: { 'test:replace': () => (): ItemStack => new ItemStack('minecraft:bone', 3) },
  });

  expect(replaced.roll('test:reward', {})).toMatchObject([{ typeId: 'minecraft:bone', amount: 3 }]);
});

it('rejects unsupported clocks, invalid chances and unsupported filters without applying those rules', () => {
  const report = vi.fn();
  const modifiers = [
    { id: 'test:clock', target, conditions: [{ condition: 'core:time_check', clock: 'test:moon', value: 0 }] },
    { id: 'test:chances', target, conditions: [{ condition: 'core:table_bonus', enchantment: 'minecraft:fortune', chances: [] }] },
    { id: 'test:filter', target, modify_drops: [{ match: { item: 'minecraft:stick' }, functions: [
      { function: 'core:filtered', item_filter: { components: { custom_data: true } }, on_pass: { function: 'core:discard' } },
    ] }] },
  ];

  expect(compileLoot([{ modifiers }]).rules(report)).toEqual([]);
  expect(report.mock.calls.map(([id]) => id)).toEqual(['test:clock', 'test:chances', 'test:filter']);
});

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

  expect(rule.target).toBe('minecraft:wheat');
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

it('keeps player-only credit separate from pet credit in shared predicates', () => {
  const report = vi.fn();
  const bundles = [{
    predicates: [{ id: 'guild:credit', conditions: [{ condition: 'minecraft:killed_by_player_or_pets' }] }],
    modifiers: [
      { id: 'guild:hunt', target, conditions: [{ condition: 'core:ref', name: 'guild:credit' }] },
      { id: 'guild:player', target, conditions: [{ condition: 'killed_by_player' }] },
    ],
  }];
  const [hunt, player] = compileLoot(bundles).rules(report);
  const reader = componentReader(bundles);
  const wolf = (tamed: boolean): LootContext => ({
    killer: 'minecraft:wolf', killerComponents: reader.read('attacker', { hasComponent: id => tamed && id === 'minecraft:is_tamed' }),
  });

  for (const context of [{}, { killer: 'minecraft:wolf' }, wolf(false)]) {
    expect(hunt.matches(context)).toBe(false);
    expect(player.matches(context)).toBe(false);
  }

  const pet = wolf(true);

  expect(hunt.matches(pet)).toBe(true);
  expect(player.matches(pet)).toBe(false);
  expect(hunt.matches({ killer: 'minecraft:player' })).toBe(true);
  expect(player.matches({ killer: 'minecraft:player' })).toBe(true);
  expect(report).not.toHaveBeenCalled();
});

it('adds Looting chance per level using the event random source and isolates invalid rules', () => {
  const tool = Object.assign(new ItemStack('minecraft:iron_sword'), {
    getComponent: () => ({ getEnchantment: ({ id }: { id: string }): { level: number } | undefined => id === 'minecraft:looting' ? { level: 2 } : undefined }),
  });
  const condition = { condition: 'minecraft:random_chance_with_looting', chance: 0.125, looting_multiplier: 0.25 };
  const report = vi.fn();
  const [rule] = compileLoot([{ modifiers: [
    { id: 'guild:bonus', target, conditions: [condition] },
    { id: 'guild:bad', target, conditions: [{ ...condition, looting_multiplier: 'bad' }] },
    { id: 'guild:invalid', target, conditions: [{ ...condition, chance: 2 }] },
  ] }]).rules(report);

  expect(rule.matches({}, () => 0.124)).toBe(true);
  expect(rule.matches({}, () => 0.125)).toBe(false);
  expect(rule.matches({ tool }, () => 0.624)).toBe(true);
  expect(rule.matches({ tool }, () => 0.625)).toBe(false);
  expect(report.mock.calls.map(call => call[0])).toEqual(['guild:bad', 'guild:invalid']);
});

it('uses the captured mob age for nested entity conditions and reports a missing subject', () => {
  const report = vi.fn();
  const [adult] = compileLoot([{ modifiers: [{ id: 'guild:adult', target, conditions: [
    { condition: 'core:not', term: { condition: 'minecraft:is_baby' } },
  ] }] }]).rules(report);

  expect(adult.matches({ isBaby: false })).toBe(true);
  expect(adult.matches({ isBaby: true })).toBe(false);
  expect(adult.matches({ entity: 'minecraft:zombie' })).toBe(false);
  expect(report).toHaveBeenCalledWith('guild:adult', expect.objectContaining({ message: 'is_baby requires the original mob' }));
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

it('uses the live native table and nested references with the original kill and tool context', () => {
  const { classes, tables, lookup, generate } = nativeLoot;
  const pool = (entries: unknown[], conditions: unknown[] = []): LootRecord => ({ entries, conditions, rolls: { min: 1, max: 1 }, bonusRolls: { min: 0, max: 0 } });
  const item = (count: number): InstanceType<typeof classes.LootItem> => new classes.LootItem({ name: { id: 'minecraft:phantom_membrane' }, weight: 1, quality: 0, conditions: [],
    functions: [new classes.SetItemCountFunction({ count: { min: count, max: count }, conditions: [] }),
      new classes.LootingEnchantFunction({ count: { min: 1, max: 1 }, conditions: [] })] });
  const reference = (path: string): InstanceType<typeof classes.LootTableReference> => new classes.LootTableReference({ path, weight: 1, quality: 0 });
  const tool = Object.assign(new ItemStack('minecraft:diamond_sword'), {
    getComponent: () => ({ getEnchantment: (): { level: number } => ({ level: 3 }) }),
  });

  tables.set('entities/phantom', { path: 'loot_tables/entities/phantom.json', pools: [pool([item(1)], [new classes.KilledByPlayerCondition()])] });
  tables.set('test/parent', { path: 'loot_tables/test/parent.json', pools: [pool([reference('loot_tables/entities/phantom.json')])] });
  tables.set('test/zero', { path: 'loot_tables/test/zero.json', pools: [pool([item(0)])] });
  const unrestricted = { min: -0x80000000, max: 0x80000000 };

  tables.set('test/tool', { path: 'loot_tables/test/tool.json', pools: [pool([item(1)], [new classes.MatchToolCondition({
    itemName: 'minecraft:diamond_sword', count: unrestricted, durability: unrestricted, enchantments: [],
    itemTagsAll: [], itemTagsAny: [], itemTagsNone: [],
  })])] });
  tables.set('test/cycle', { path: 'loot_tables/test/cycle.json', pools: [pool([reference('loot_tables/test/cycle.json')])] });
  tables.set('test/unsupported', { path: 'loot_tables/test/unsupported.json', pools: [{ ...pool([item(1)]), tiers: {} }] });
  lookup.mockClear();
  generate.mockClear();

  try {
    const compiled = compileLoot([{ tables: ['parent', 'zero', 'tool', 'cycle', 'unsupported', 'missing'].map(name => ({ id: `test:${name}`, pools: [{ entries: [
      { type: 'loot_table', name: `loot_tables/test/${name}.json` },
    ] }] })) }]);

    const direct = { tables: [{ id: 'test:published', pools: [{ entries: [{ type: 'loot_table', name: 'loot_tables/entities/phantom.json' }] }] }] };
    const publication = publishNativeLootReferences(direct, 'test');
    const alias = publication.tables?.[1];

    expect(alias).toMatchObject({ path: 'entities/phantom', contextual: true, steps: [] });
    expect(publication.tables?.[0]).toMatchObject({ pools: [{ entries: [{ type: 'loot_table', name: alias?.id }] }] });
    expect(direct.tables[0].pools[0].entries[0].name).toBe('loot_tables/entities/phantom.json');
    expect(publishNativeLootReferences(publication, 'test')).toBe(publication);
    expect(compileLoot([publication]).roll('test:published', { killer: 'minecraft:player', tool })).toMatchObject([{ typeId: 'minecraft:phantom_membrane', amount: 4 }]);
    lookup.mockClear();
    expect(nativeLootTablePath('loot_tables/entities/phantom.json')).toBe('entities/phantom');
    expect(nativeLootTablePath('loot_tables/../phantom.json')).toBeUndefined();
    expect(nativeLootTablePath('loot_tables//phantom.json')).toBeUndefined();
    expect(compiled.roll('test:parent', { killer: 'minecraft:zombie', tool })).toEqual([]);
    expect(compiled.roll('test:parent', { killer: 'minecraft:player' })).toMatchObject([{ typeId: 'minecraft:phantom_membrane', amount: 1 }]);
    expect(compiled.roll('test:parent', { killer: 'minecraft:player', tool })).toMatchObject([{ typeId: 'minecraft:phantom_membrane', amount: 4 }]);
    expect(lookup.mock.calls).toEqual([['test/parent'], ['entities/phantom']]);
    expect(generate).not.toHaveBeenCalled();
    expect(compiled.roll('test:zero', { killer: 'minecraft:player', tool })).toEqual([]);
    const authored = compileLoot([{ tables: [{ id: 'test:authored', pools: [{ entries: [{ type: 'item', name: 'minecraft:stick',
      functions: [{ function: 'looting_enchant', count: 1, limit: 1 }] }] }] }] }]);

    expect(authored.roll('test:authored', { killer: 'minecraft:player', tool })).toMatchObject([{ typeId: 'minecraft:stick', amount: 4 }]);
    expect(compiled.roll('test:tool', {})).toEqual([]);
    expect(compiled.roll('test:tool', { tool })).toMatchObject([{ typeId: 'minecraft:phantom_membrane', amount: 4 }]);
    expect(() => compiled.roll('test:cycle', {})).toThrow(/cyclic native loot reference/);
    expect(() => compiled.roll('test:unsupported', {})).toThrow(/unsupported pool/);
    expect(() => compiled.roll('test:missing', {})).toThrow(/missing native loot table/);
  } finally { tables.clear(); }
});
