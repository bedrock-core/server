import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

/** Use the public workspace Runner when present, or the installed package. */
export async function loadBdsRunner() {
  const sibling = fileURLToPath(new URL('../../bds-runner/src/index.ts', import.meta.url));
  const entry = process.env.BC_BDS_RUNNER_ROOT ? path.resolve(process.env.BC_BDS_RUNNER_ROOT, 'src/index.ts')
    : await access(sibling).then(() => sibling, () => '@bedrock-core/bds-runner');
  return createJiti(import.meta.url).import(entry);
}
