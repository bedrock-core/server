import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setupProject, run } from '../../../../builder/test-support/project.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

export function setup(t: TestContext, fixture: 'server-loot') {
  return setupProject(t, fileURLToPath(new URL('./fixtures/' + fixture, import.meta.url)), {
    '@bedrock-core/builder': join(root, 'builder'),
    '@bedrock-core/builder-generator': join(root, 'builder/packages/generator'),
    '@bedrock-core/server-plugin': join(root, 'server/packages/server-plugin'),
    '@bedrock-core/server-runtime': join(root, 'server/packages/server-runtime'),
    '@minecraft': join(root, 'server/node_modules/@minecraft'),
  });
}

export { run };
