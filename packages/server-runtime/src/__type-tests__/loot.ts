import { core, type AddonManifest } from '@bedrock-core/server-runtime';
import { registerLoot, type LootData, type LootModifier, type LootTable } from '@bedrock-core/server-runtime/loot';

declare module '@bedrock-core/server-runtime/loot' {
  interface LootConditionRegistry { 'types:rank': { tag: string } }
  interface LootFunctionRegistry { 'types:inscribe': { label: string } }
}

export const table = {
  pools: [{ rolls: 1, entries: [{ type: 'item', name: 'minecraft:iron_sword', functions: [
    { function: 'specific_enchants', enchants: [{ id: 'sharpness', level: 2 }] },
    { function: 'types:inscribe', label: 'Captain', conditions: [{ condition: 'types:rank', tag: 'captain' }] },
  ] }] }],
} satisfies LootTable;

export const modifier = { id: 'types:sentinel', target: { source: 'entity_death', entity: 'types:sentinel' } } satisfies LootModifier;
export const publication = { modifiers: [modifier], tables: [{ id: 'types:cache', ...table }] } satisfies LootData;

export const mining = { id: 'types:ore', target: { source: 'block_break', block: 'minecraft:iron_ore' },
  conditions: [{ condition: 'core:not', term: { condition: 'match_tool', item: 'minecraft:wooden_pickaxe' } }] } satisfies LootModifier;

export const gear = { id: 'types:patrol', target: { source: 'entity_equipment', entity: 'minecraft:skeleton', slot: 'slot.weapon.mainhand', item: 'minecraft:bow' },
  table: 'relics:crossbow' } satisfies LootModifier;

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
  // @ts-expect-error A declared function requires its own payload.
  { function: 'types:inscribe' },
  // @ts-expect-error An undeclared addon function has no contract.
  { function: 'types:missing' },
] }] }] };
