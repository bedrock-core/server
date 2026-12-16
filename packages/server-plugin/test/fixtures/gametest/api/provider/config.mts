import { defineConfig } from '@bedrock-core/builder';
import server from '@bedrock-core/server-plugin';

defineConfig({
  profiles: {
    default: {
      packs: { behaviorPack: { input: 'packs/BP', output: 'dist/behaviorPack' } },
      plugins: [server()],
    },
  },
});
