import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setupProject, run } from '../../../../builder/test-support/project.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

export function setup(t: TestContext, fixture: 'i18n') {
  return setupProject(t, fileURLToPath(new URL('./fixtures/' + fixture, import.meta.url)), {
    '@bedrock-core/builder': join(root, 'builder'),
    '@bedrock-core/i18n': join(root, 'server/packages/i18n'),
    '@minecraft': join(root, 'server/node_modules/@minecraft'),
  });
}

export { run };
