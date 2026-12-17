import { defineConfig, type BuildPlugin } from '@bedrock-core/builder';
import server from '@bedrock-core/server-plugin';

const generateQuotePreview: BuildPlugin = {
  name: 'quote-preview',
  buildPack: {
    filter: { id: 'quote-preview.ts' },
    async handler(pack) {
      const [file] = this.files;

      this.consume([file.absolutePath]);
      return [{ kind: 'json', pack: pack.id, path: 'quote-preview.json', value: await this.evaluate(file) }];
    },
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
