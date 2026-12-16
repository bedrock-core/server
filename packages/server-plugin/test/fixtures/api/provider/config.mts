import { defineConfig } from '@bedrock-core/builder';
import server from '@bedrock-core/server-plugin';

defineConfig({
  profiles: {
    default: {
      packs: {
        trading: { input: 'packs/BP', output: 'dist/trading' },
        catalog: { input: 'packs/catalog', output: 'dist/catalog' },
      },
      plugins: [server()],
    },
  },
});
