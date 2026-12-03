import { defineConfig } from 'eslint/config';
import baseConfig from '../../eslint.config.mjs';

export default defineConfig([
  ...baseConfig,
  { basePath: import.meta.dirname, ignores: ['**/__tests__/**'] },
]);
