import { registerLoot } from '@bedrock-core/server-runtime/loot';

declare module '@bedrock-core/server-runtime/loot' {
  interface LootConditionRegistry {
    'core_fixture:in_dimension': { id: string };
  }
  interface LootFunctionRegistry {
    'core_fixture:record_context': { label: string };
  }
}

export const miningLoot = registerLoot({
  conditions: {
    'core_fixture:in_dimension': ({ id }, context) => context.dimension === id,
  },
  functions: {
    'core_fixture:record_context': ({ label }, item, context) => {
      item.nameTag = label;
      item.setLore([context.dimension ?? '', Object.keys(context).sort().join(',')]);

      return item;
    },
  },
});
