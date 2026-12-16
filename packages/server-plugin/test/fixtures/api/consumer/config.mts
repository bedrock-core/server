import { defineConfig, type BuildPlugin } from '@bedrock-core/builder';
import server from '@bedrock-core/server-plugin';

const generateQuotePreview: BuildPlugin = {
  name: 'quote-preview',
  setup(api) {
    api.file({
      include: 'quote-preview.ts',
      async transform(file, context) {
        return [{ kind: 'json', pack: context.pack.id, path: 'quote-preview.json', value: await context.evaluate(file) }];
      },
    });
  },
};

defineConfig({
  profiles: {
    default: {
      packs: { client: { input: 'packs/BP', output: 'dist/client' } },
      plugins: [server(), generateQuotePreview],
    },
  },
});
