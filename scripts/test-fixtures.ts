import { randomUUID } from 'node:crypto';
import { watchFile, unwatchFile } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectConfig } from '@bedrock-core/builder/config';
import type { BuildOptions, BuildPlugin, BuildResult } from '@bedrock-core/builder/runner';
import { createJiti } from 'jiti';

const project = fileURLToPath(new URL('../packages/test-fixtures/', import.meta.url));
const configFile = path.join(project, 'config.json');
const jiti = createJiti(import.meta.url);

async function builder<T>(entry: './runner' | './watch'): Promise<T> {
  const root = process.env.BC_BUILDER_ROOT;

  if (!root) { return jiti.import<T>('@bedrock-core/builder/' + entry.slice(2)); }

  const directory = path.resolve(root);
  const pkg: { name?: string; exports?: Record<string, string | { default?: string }> } = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
  const target = pkg.exports?.[entry];
  const file = typeof target === 'string' ? target : target?.default;

  if (pkg.name !== '@bedrock-core/builder' || !file) { throw new Error('BC_BUILDER_ROOT must name a Builder checkout that exports ' + entry); }

  return jiti.import<T>(path.join(directory, file));
}

async function options(configPath: string, profile: string): Promise<BuildOptions> {
  const root = process.env.BC_BUILDER_ROOT;

  if (!root) { return { configPath, profile }; }

  const require = createRequire(path.join(path.resolve(root), 'package.json'));
  const bundler = await jiti.import<BuildPlugin>(require.resolve('@bedrock-core/builder-bundler/plugin'));

  return { configPath, profile, stages: { bundler } };
}

async function selectProfile(file: string, profile: string, targetVersion?: string): Promise<void> {
  const config: ProjectConfig = JSON.parse(await readFile(configFile, 'utf8'));
  const selected = config.bedrockCore.profiles[profile];

  if (!selected?.export) { throw new Error('Unknown fixture profile: ' + profile); }

  // Builder expects one export per configured pack. The profile destinations select this suite.
  const packs = Object.fromEntries(Object.keys(selected.export).map((id) => {
    const source = config.packs[id];

    if (!source) { throw new Error('Fixture profile exports an unknown pack: ' + id); }

    return [id, source];
  }));
  const { bundler, ...stages } = selected.stages ?? {};
  const bundlerSettings = typeof bundler === 'object' ? { target: 'es2023', ...bundler } : bundler ?? { target: 'es2023' };

  await writeFile(file, JSON.stringify({
    ...config, packs, targetVersion: targetVersion ?? config.targetVersion,
    bedrockCore: {
      ...config.bedrockCore,
      profiles: { [profile]: {
        ...selected,
        debug: true,
        stages: {
          'manifest': true, 'generator': false, 'guides': false, 'i18n': false, 'ui-compiler': false,
          'bundler': bundlerSettings,
          ...stages,
        },
      } },
    },
  }));
}

/** Build one suite from the shared fixture project. */
export async function buildFixtures(profile: string, targetVersion?: string): Promise<BuildResult> {
  const file = path.join(project, `.fixture-${randomUUID()}.json`);

  try {
    await selectProfile(file, profile, targetVersion);
    const { runBuild } = await builder<typeof import('@bedrock-core/builder/runner')>('./runner');

    return await runBuild(await options(file, profile));
  } finally { await rm(file, { force: true }); }
}

async function watchFixtures(profile: string): Promise<void> {
  const file = path.join(project, `.fixture-${randomUUID()}.json`);
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  let refresh = Promise.resolve();

  const reload = (): void => {
    refresh = refresh.then(() => selectProfile(file, profile)).catch(error => console.error(error));
  };

  try {
    await selectProfile(file, profile);
    const { watchBuild } = await builder<typeof import('@bedrock-core/builder/watch')>('./watch');

    watchFile(configFile, { interval: 250 }, reload);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    await watchBuild({
      ...await options(file, profile),
      signal: controller.signal,
      onBuild: result => console.info(`Built ${result.packs.length} fixture packs`),
      onError: error => console.error(error),
    });
  } finally {
    unwatchFile(configFile, reload);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await refresh;
    await rm(file, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, profile = 'default'] = process.argv.slice(2);

  if (command === 'build') {
    await buildFixtures(profile);
  } else if (command === 'watch') {
    await watchFixtures(profile);
  } else {
    throw new Error('Usage: node scripts/test-fixtures.ts <build|watch> [profile]');
  }
}
