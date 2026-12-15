import { defineConfig } from '@bedrock-core/builder';
import { generator } from '@bedrock-core/builder-generator';
import { server } from '@bedrock-core/server-plugin';

export default defineConfig({
  profiles: {
    default: {
      packs: {
        ranger: { input: 'packs/Ranger', output: 'dist/ranger' },
        workshop: { input: 'packs/Workshop', output: 'dist/workshop' },
        outpost: { input: 'packs/Outpost', output: 'dist/outpost' },
      },
      plugins: [server(), generator()],
    },
  },
});
