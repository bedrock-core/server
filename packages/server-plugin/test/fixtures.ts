import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setupProject, run } from '@bedrock-core/builder/testing';

const root = fileURLToPath(new URL('../../../', import.meta.url));

export function setup(t: TestContext, fixture: 'server-loot') {
  return setupProject(t, fileURLToPath(new URL('./fixtures/' + fixture, import.meta.url)), {
    '@bedrock-core/builder': join(root, 'node_modules/@bedrock-core/builder'),
    '@bedrock-core/builder-generator': join(root, 'node_modules/@bedrock-core/builder-generator'),
    '@bedrock-core/server-plugin': join(root, 'packages/server-plugin'),
    '@bedrock-core/server-runtime': join(root, 'packages/server-runtime'),
    '@minecraft': join(root, 'node_modules/@minecraft'),
  });
}

export { run };
