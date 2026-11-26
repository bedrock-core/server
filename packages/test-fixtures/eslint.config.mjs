import minecraftLinting from 'eslint-plugin-minecraft-linting';
import { defineConfig } from 'eslint/config';
import baseConfig from '../../eslint.config.mjs';

export default defineConfig([
  ...baseConfig,
  {
    basePath: import.meta.dirname,
    ignores: ['.*/**', '.*', '**/*.generated.*', '**/*.*js', 'filters/**', '*.json', '*.md'],
  },
  {
    basePath: import.meta.dirname,
    files: ['**/*.ts', '**/*.tsx'],
    plugins: { '@minecraft': minecraftLinting },
    rules: { '@minecraft/avoid-unnecessary-command': 'error' },
  },
]);
