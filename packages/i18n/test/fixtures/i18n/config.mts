import { defineConfig } from '@bedrock-core/builder';
import { i18n } from '@bedrock-core/i18n/builder';

defineConfig({
  profiles: {
    default: {
      packs: {
        resources: { input: 'packs/resources', output: 'dist/resources' },
      },
      plugins: [i18n()],
    },
  },
});
