import { core } from '@bedrock-core/server-runtime';
import { registerLoot } from '@bedrock-core/server-runtime/loot';
import manifest from '../manifest.json';

declare module '@bedrock-core/server-runtime/loot' {
  interface LootFunctionRegistry { 'ranger:inscribe': { label: string } }
}

core.register({ manifest, loot: registerLoot({
  functions: {
    'ranger:inscribe': ({ label }, stack) => {
      stack.nameTag = label;

      return stack;
    },
  },
}) });

export default 'ranger-entry';
