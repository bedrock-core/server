import { core, type AddonManifest } from '@bedrock-core/server-runtime';
import { registerLoot, type LootData } from '@bedrock-core/server-runtime/loot';
import type { LootItemModifier, LootModifier, LootPredicate, LootTable } from '@bedrock-core/server-plugin/loot';

declare module '@bedrock-core/server-runtime/loot' {
  interface LootConditionRegistry { 'types:rank': { tag: string } }
  interface LootFunctionRegistry { 'types:inscribe': { label: string } }
}

export const table = {
  pools: [{ rolls: 1, entries: [{ type: 'item', name: 'minecraft:iron_sword', functions: [
    { function: 'minecraft:furnace_smelt' },
    { function: 'specific_enchants', enchants: [{ id: 'sharpness', level: 2 }] },
    { function: 'types:inscribe', label: 'Captain', conditions: [{ condition: 'types:rank', tag: 'captain' }] },
  ] }] }],
} satisfies LootTable;

export const modifier = { id: 'types:sentinel', target: { source: 'entity_death', entity: 'types:sentinel' } } satisfies LootModifier;
export const offspring = { ...modifier, conditions: [{ condition: 'core:not', term: { condition: 'minecraft:is_baby' } }],
  pools: [{ entries: [
    { type: 'item', name: 'minecraft:pig_spawn_egg', functions: [{ function: 'set_actor_id', id: 'minecraft:sheep' }] },
    { type: 'item', name: 'minecraft:chest', functions: [{ function: 'fill_container', loot_table: 'loot_tables/types/gift.json',
      conditions: [{ condition: 'minecraft:random_difficulty_chance', default_chance: 0, hard: 1 }] }] },
  ] }] } satisfies LootModifier;
export const publication = { modifiers: [modifier], tables: [{ id: 'types:cache', pools: [{ entries: [
  { type: 'item', name: 'minecraft:iron_sword', functions: [{ function: 'types:inscribe', label: 'Captain' }] },
] }] }] } satisfies LootData;

export const mining = { id: 'types:ore', target: { source: 'block_break', block: 'minecraft:iron_ore' },
  conditions: [{ condition: 'core:not', term: { condition: 'match_tool', item: 'minecraft:wooden_pickaxe' } }] } satisfies LootModifier;

export const charged = { ...mining, target: { source: 'block_break', block: { has_component: 'relics:charged' } },
  conditions: [{ condition: 'core:has_component', target: 'this', component: 'minecraft:health' }] } satisfies LootModifier;
export const babyTarget = { ...modifier, target: { source: 'entity_death', entity: { has_component: 'minecraft:is_baby' } } } satisfies LootModifier;
export const markedItem = { id: 'types:marked', functions: [{ function: 'core:discard', conditions: [
  { condition: 'core:not', term: { condition: 'core:has_component', target: 'item', component: 'relics:charged' } },
] }] } satisfies LootItemModifier;
// @ts-expect-error Entity filters refer to Script API components.
export const behaviorTarget: LootModifier = { ...modifier, target: { source: 'entity_death', entity: { has_component: 'minecraft:behavior.panic' } } };
// @ts-expect-error Event-level checks have no selected stack.
export const selectedAtEvent: LootModifier = { ...mining, conditions: [{ condition: 'core:has_component', target: 'item', component: 'relics:charged' }] };

export const gear = { id: 'types:patrol', target: { source: 'entity_equipment', entity: 'minecraft:skeleton', slot: 'slot.weapon.mainhand', item: 'minecraft:bow' },
  table: 'relics:crossbow' } satisfies LootModifier;

export const labels: LootItemModifier = { id: 'types:name', functions: [
  { function: 'minecraft:set_name', name: 'Scout', conditions: [{ condition: 'minecraft:random_chance', chance: 0.5 }] },
  { function: 'types:inscribe', label: 'Scout' },
  // @ts-expect-error A standalone item modifier only has an existing stack.
  { function: 'furnace_smelt' },
  // @ts-expect-error The scripted name handler needs the name to apply.
  { function: 'set_name' },
] };
export const gates: LootPredicate = { id: 'types:hunt', conditions: [
  { condition: 'core:entity_scores', entity: 'attacker', scores: { rank: { min: 5 } } },
  { condition: 'core:table_bonus', enchantment: 'minecraft:fortune', chances: [0, 1] },
  { condition: 'core:time_check', period: 24000, value: { max: 12000 } },
  { condition: 'core:not', term: { condition: 'types:rank', tag: 'captain' } },
  { condition: 'core:not', term: { condition: 'minecraft:killed_by_player_or_pets' } },
  { condition: 'random_chance_with_looting', chance: 0.1, looting_multiplier: 0.05 },
  // @ts-expect-error Scripted Looting checks require an explicit multiplier.
  { condition: 'random_chance_with_looting', chance: 0.1 },
  // @ts-expect-error A shared predicate can be called without a loot subject.
  { condition: 'core:all_of', terms: [{ condition: 'is_baby' }] },
] };
export const enchantedReward: LootItemModifier = { id: 'types:enchanted_reward', functions: [
  { function: 'core:apply_bonus', enchantment: 'minecraft:fortune', formula: 'minecraft:uniform_bonus_count', parameters: { bonusMultiplier: 2 } },
  { function: 'core:limit_count', limit: { max: 8 } },
  { function: 'core:filtered', item_filter: { item: 'minecraft:emerald', count: { range_min: 2 } },
    on_pass: { function: 'core:copy_name', source: 'this' }, on_fail: [{ function: 'types:inscribe', label: 'Scout' }] },
  // @ts-expect-error Filter branches process an already selected stack.
  { function: 'core:filtered', item_filter: {}, on_pass: { function: 'minecraft:furnace_smelt' } },
  // @ts-expect-error Binomial bonuses require the chance and extra trial count.
  { function: 'core:apply_bonus', enchantment: 'minecraft:fortune', formula: 'minecraft:binomial_with_bonus_count', parameters: { probability: 1 } },
] };
// @ts-expect-error A bonus egg needs an explicit target entity.
export const inheritedEgg: LootModifier = { ...modifier, pools: [{ entries: [{ type: 'item', name: 'minecraft:pig_spawn_egg', functions: [{ function: 'set_actor_id' }] }] }] };
// @ts-expect-error Block-break conditions have no original mob.
export const babyBlock: LootModifier = { ...mining, conditions: [{ condition: 'is_baby' }] };
// @ts-expect-error Mob gear supports the six hand and armor slots.
export const saddle: LootModifier = { ...gear, target: { ...gear.target, slot: 'slot.saddle' } };
// @ts-expect-error Existing drops use the scripted function set.
export const invalidDrop: LootModifier = { ...modifier, modify_drops: [{ match: { item: 'minecraft:iron_ore' }, functions: [{ function: 'minecraft:furnace_smelt' }] }] };

// @ts-expect-error A mob slot rolls a named native table.
export const invalidEquipment: LootModifier = { ...gear, pools: [] };

// @ts-expect-error The player break event has no native stacks to transform.
export const invalidBreak: LootModifier = { ...mining, modify_drops: [] };

export function install(manifest: AddonManifest): void {
  const { loot } = core.register({ manifest, loot: registerLoot({
    conditions: { 'types:rank': ({ tag }, context) => context.entityTags?.includes(tag) === true },
    functions: { 'types:inscribe': ({ label }, item) => {
      item.nameTag = label;

      return item;
    } },
  }) });

  loot.roll('types:cache');
}

export const invalid: LootTable = { pools: [{ entries: [{ type: 'item', name: 'minecraft:stick', functions: [
  // @ts-expect-error Native namespaces use the same known function IDs as unprefixed names.
  { function: 'minecraft:set_cout', count: 2 },
  // @ts-expect-error Bedrock enchantment levels use numeric values.
  { function: 'specific_enchants', enchants: [{ id: 'sharpness', level: 'two' }] },
  // @ts-expect-error A declared function requires its own payload.
  { function: 'types:inscribe' },
  // @ts-expect-error An undeclared addon function has no contract.
  { function: 'types:missing' },
] }] }] };
