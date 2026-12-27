import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { cli } from '@bedrock-core/builder/testing';

const fixture = fileURLToPath(new URL('./fixtures/api/', import.meta.url));
const dependencies = fileURLToPath(new URL('../../../node_modules/', import.meta.url));
const linkKind = process.platform === 'win32' ? 'junction' : 'dir';

function build(config: string, failure?: RegExp): { compilations: readonly { id: string; status: string }[] } {
  const result = spawnSync(process.execPath, [...process.execArgv, cli, 'build', '--config', config], { encoding: 'utf8' });

  assert.ifError(result.error);

  if (failure) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, failure);

    return { compilations: [] };
  } else {
    assert.equal(result.status, 0, result.stderr);

    return JSON.parse(result.stdout);
  }
}

async function linkRuntime(project: string): Promise<string> {
  const scope = path.join(project, 'node_modules/@bedrock-core');

  await mkdir(scope, { recursive: true });
  await symlink(path.join(dependencies, '@minecraft'), path.join(project, 'node_modules/@minecraft'), linkKind);

  for (const name of ['observable', 'server-runtime']) {
    await symlink(path.join(dependencies, '@bedrock-core', name), path.join(scope, name), linkKind);
  }

  return scope;
}

async function linkBuildTools(project: string): Promise<void> {
  const scope = path.join(project, 'node_modules/@bedrock-core');

  await symlink(path.join(dependencies, '@bedrock-core/builder'), path.join(scope, 'builder'), linkKind);
  await symlink(path.join(dependencies, '@bedrock-core/server-plugin'), path.join(scope, 'server-plugin'), linkKind);
}

async function installedConsumer(root: string, name: string, provider: string): Promise<string> {
  const project = path.join(root, name);
  const scope = path.join(project, 'node_modules', '@fixture');

  await cp(path.join(fixture, 'consumer'), project, { recursive: true });
  await mkdir(scope, { recursive: true });
  await linkRuntime(project);
  await symlink(provider, path.join(scope, 'trading'), linkKind);

  return project;
}

test('builds API and loot with only the combined Server package visible to the addon', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bedrock-core-server-'));

  t.after(() => rm(root, { force: true, recursive: true }));
  const scope = path.join(root, 'node_modules/@bedrock-core');
  const pack = path.join(root, 'packs/BP');
  const config = path.join(root, 'config.mts');

  await mkdir(scope, { recursive: true });
  await symlink(path.resolve(dependencies, '..'), path.join(scope, 'server'), linkKind);
  await symlink(path.join(dependencies, '@bedrock-core/builder'), path.join(scope, 'builder'), linkKind);
  await mkdir(path.join(pack, 'scripts'), { recursive: true });
  await mkdir(path.join(pack, 'loot_tables'));
  await cp(path.join(fixture, 'provider/packs/BP/manifest.json'), path.join(pack, 'manifest.json'));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: '@fixture/combined', version: '1.0.0', type: 'module',
    exports: { '.': './packs/BP/api.ts', './manifest.json': './packs/BP/manifest.json' },
  }));
  await writeFile(config, `
    import { defineConfig } from '@bedrock-core/builder';
    import { server } from '@bedrock-core/server/plugin';
    defineConfig({ profiles: { default: {
      packs: { trading: { input: 'packs/BP', output: 'dist/trading' } }, plugins: [server()],
    } } });
  `);
  await writeFile(path.join(pack, 'api.ts'), 'export const trading = { async read(): Promise<number> { return 73; } };');
  await writeFile(path.join(pack, 'scripts/main.ts'), `
    import { core, registerModule } from '@bedrock-core/server';
    import { trading } from '../api';
    import manifest from '../manifest.json';
    core.register({ manifest, trading: registerModule(trading) });
  `);
  await writeFile(path.join(pack, 'loot_tables/reward.json'), JSON.stringify({
    id: 'fixture_trading:reward', pools: [{ rolls: 1, entries: [{ type: 'item', name: 'minecraft:emerald', weight: 1 }] }],
  }));

  build(config);
  assert.match(await readFile(path.join(root, 'dist/trading/scripts/main.js'), 'utf8'), /fixture_trading:reward/);
  assert.match(await readFile(path.join(root, 'dist/api/entries/index.js'), 'utf8'), /@bedrock-core\/server-runtime\/api\/client/);
});

test('build emits the provider and a portable npm client with independently usable types and shared values', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bedrock-core-server-api-'));

  t.after(() => rm(root, { force: true, recursive: true }));
  const provider = path.join(root, 'provider');
  const config = path.join(provider, 'config.mts');
  const packageFile = path.join(provider, 'package.json');

  await cp(path.join(fixture, 'provider'), provider, { recursive: true });
  await linkRuntime(provider);
  await linkBuildTools(provider);
  const authoredPackage = await readFile(packageFile, 'utf8');

  build(config);
  const warm = build(config).compilations;

  assert.ok(warm.some(job => job.id === 'output:dist/api' && job.status === 'cached'), JSON.stringify(warm));

  const artifact = path.join(provider, 'dist', 'api');
  const scripts = await readFile(path.join(provider, 'dist/trading/scripts/main.js'), 'utf8');

  await assert.rejects(readFile(path.join(artifact, 'package.json')), { code: 'ENOENT' });
  assert.equal(await readFile(packageFile, 'utf8'), authoredPackage);
  assert.equal(JSON.parse(await readFile(path.join(artifact, 'identity/fixture_trading.json'), 'utf8')).namespace, 'fixture_trading');
  assert.equal(JSON.parse(await readFile(path.join(artifact, 'identity/fixture_catalog.json'), 'utf8')).namespace, 'fixture_catalog');
  await assert.rejects(readFile(path.join(artifact, 'entries/types.js')), { code: 'ENOENT' });
  assert.match(scripts, /1729/);
  assert.match(scripts, /registerModule/);
  assert.match(scripts, /defineApiModule\("@fixture\/trading"/);
  assert.doesNotMatch(scripts, /defineApiModule\("@fixture\/trading\/catalog"/);
  assert.match(await readFile(path.join(provider, 'dist/catalog/scripts/main.js'), 'utf8'), /defineApiModule\("@fixture\/trading\/catalog"/);
  const providerRegistration = /\b\w+(?:\$\d+)?\.register\(\{[\s\S]*?trading:\s*registerModule\(trading\)/.exec(scripts);

  assert.ok(providerRegistration && scripts.indexOf('defineApiModule("@fixture/trading"') < providerRegistration.index);
  const portableEntry = await readFile(path.join(artifact, 'entries/index.js'), 'utf8');

  assert.doesNotMatch(portableEntry, /1729/);
  assert.match(portableEntry, /@bedrock-core\/server-runtime\/api\/client/);
  assert.doesNotMatch(await readFile(path.join(artifact, 'entries/index.build.js'), 'utf8'), /server-runtime\/api\/client/);

  const local = await installedConsumer(root, 'linked-consumer', provider);

  await linkBuildTools(local);
  const localManifest = path.join(local, 'packs/BP/manifest.json');
  const authored = JSON.parse(await readFile(localManifest, 'utf8'));

  authored.dependencies = authored.dependencies.filter((entry: { module_name: string }) => entry.module_name !== '@fixture/trading');
  await writeFile(localManifest, JSON.stringify(authored));
  build(path.join(local, 'config.mts'));
  const localNative = JSON.parse(await readFile(path.join(local, 'dist/client/manifest.json'), 'utf8'));

  assert.deepEqual(localNative.dependencies, authored.dependencies);
  const localBundle = await readFile(path.join(local, 'dist/client/scripts/main.js'), 'utf8');

  assert.match(localBundle, /fixture_trading/);
  assert.doesNotMatch(localBundle, /Trade declined/);

  const portable = path.join(root, 'portable');

  await cp(artifact, path.join(portable, 'dist/api'), { recursive: true });
  await cp(packageFile, path.join(portable, 'package.json'));
  await linkRuntime(portable);
  const consumer = await installedConsumer(root, 'package-consumer', portable);
  const options = {
    strict: true, noEmit: true,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  };
  const consumerEntry = path.join(consumer, 'packs/BP/scripts/main.ts');
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([consumerEntry, path.join(consumer, 'public-types.ts')], options));

  assert.deepEqual(diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), []);
  await linkBuildTools(consumer);
  build(path.join(consumer, 'config.mts'));
  const installed = await readFile(path.join(consumer, 'dist/client/scripts/main.js'), 'utf8');

  assert.match(installed, /fixture_trading/);
  assert.doesNotMatch(installed, /Trade declined/);
  assert.deepEqual(JSON.parse(await readFile(path.join(consumer, 'dist/client/quote-preview.json'), 'utf8')), {
    owner: 'fixture_trading', quoteAvailable: true, previewPrice: 17,
  });

  const { Price } = await import(pathToFileURL(path.join(portable, 'dist/api/entries/values.js')).href);

  assert.equal(Price.codec.decode(17).coins, 17);

  const nativeManifest = JSON.parse(await readFile(path.join(consumer, 'dist/client/manifest.json'), 'utf8'));

  assert.ok(nativeManifest.dependencies.some((dependency: { uuid?: string }) => dependency.uuid === '8bd57872-79ed-4923-8f18-af3f33a0cb00'));

  const plain = await installedConsumer(root, 'plain-consumer', portable);
  const plainConfig = path.join(plain, 'config.mts');

  await symlink(path.join(dependencies, '@bedrock-core/builder'), path.join(plain, 'node_modules/@bedrock-core/builder'), linkKind);
  await writeFile(path.join(plain, 'packs/BP/manifest.json'), JSON.stringify(authored));
  await writeFile(plainConfig, `
    import { defineConfig } from '@bedrock-core/builder';
    defineConfig({ profiles: { default: {
      packs: { client: { input: 'packs/BP', output: 'dist/client' } },
    } } });
  `);
  build(plainConfig);
  const plainBundle = await readFile(path.join(plain, 'dist/client/scripts/main.js'), 'utf8');

  assert.match(plainBundle, /fixture_trading/);
  assert.doesNotMatch(plainBundle, /Trade declined/);
  assert.deepEqual(JSON.parse(await readFile(path.join(plain, 'dist/client/manifest.json'), 'utf8')).dependencies, authored.dependencies);

  const custom = path.join(provider, 'alternate.mts');
  const defaultConfig = await readFile(config, 'utf8');

  await writeFile(custom, defaultConfig.replace('server()', 'server({ apiOutDir: \'npm/trading\' })'));
  build(custom);
  const customEntry = path.join(provider, 'npm/trading/entries/index.js');
  const goodEntry = await readFile(customEntry, 'utf8');

  assert.equal(goodEntry, portableEntry);
  await assert.rejects(readFile(path.join(provider, 'npm/trading/package.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(artifact, 'entries/index.js')), { code: 'ENOENT' });

  const sharedSource = path.join(provider, 'packs/BP/api/values.ts');
  const originalValues = await readFile(sharedSource, 'utf8');

  await writeFile(sharedSource, 'import { world } from \'@minecraft/server\';\n'
  + originalValues.replace('new Price(coins)', 'new Price(coins + world.getPlayers().length)'));
  build(custom, /Shared API values must be engine-free and self-contained/);
  assert.equal(await readFile(customEntry, 'utf8'), goodEntry);
  await writeFile(sharedSource, originalValues);

  const source = path.join(provider, 'packs/BP/api/shop.ts');

  await writeFile(source, 'export function unsupported(): string { return "private"; }\n');
  build(custom, /External addon API @fixture\/trading export unsupported/);
  assert.equal(await readFile(customEntry, 'utf8'), goodEntry);
  assert.equal(await readFile(packageFile, 'utf8'), authoredPackage);
});

test('a pack gets a client for a sibling pack\'s API and the source for its own', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bedrock-core-server-sibling-'));

  t.after(() => rm(root, { force: true, recursive: true }));
  const config = path.join(root, 'config.mts');

  await cp(path.join(fixture, 'provider'), root, { recursive: true });
  await linkRuntime(root);
  await linkBuildTools(root);

  const check = async (ownApi: string): Promise<void> => {
    await writeFile(path.join(root, 'packs/catalog/scripts/main.ts'), `
      import { core, registerModule } from '@bedrock-core/server-runtime';
      import { trading } from '@fixture/trading';
      import { catalog } from '${ownApi}';
      import manifest from '../manifest.json';
      core.register({ manifest, catalog: registerModule(catalog) });
      void trading.quote({ item: 'minecraft:emerald', quantity: 1 }, async () => true);
    `);
    build(config);
    const consumer = await readFile(path.join(root, 'dist/catalog/scripts/main.js'), 'utf8');

    assert.match(consumer, /createApiModule\("fixture_trading"/);
    assert.match(consumer, /defineApiModule\("@fixture\/trading\/catalog"/);
    assert.match(consumer, /minecraft:emerald"/);
    assert.match(consumer, /hasStock\(item\)/);
    assert.doesNotMatch(consumer, /Trade declined/);
    assert.match(await readFile(path.join(root, 'dist/trading/scripts/main.js'), 'utf8'), /Trade declined/);
  };

  // A publishable package, whose exports also point at the generated client.
  await check('../api');

  // A private addon package, whose exports point at the source and are imported by name.
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: '@fixture/trading', version: '1.0.0', type: 'module',
    exports: {
      '.': './packs/BP/api/shop.ts',
      './values': './packs/BP/api/values.ts',
      './types': './packs/BP/api/types.ts',
      './manifest.json': './packs/BP/manifest.json',
      './catalog': './packs/catalog/api.ts',
      './catalog/manifest.json': './packs/catalog/manifest.json',
    },
  }));
  await check('@fixture/trading/catalog');
});

test('builds the GameTest API projects against authored and packaged providers', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bedrock-core-api-gametest-'));

  t.after(() => rm(root, { force: true, recursive: true }));
  const samples = fileURLToPath(new URL('./fixtures/gametest/', import.meta.url));

  await cp(path.join(samples, 'api'), root, { recursive: true });

  const scope = await linkRuntime(root);

  await linkBuildTools(root);
  const local = {
    'api-provider': path.join(root, 'provider'),
    'api-optional': path.join(root, 'optional'),
  };

  await Promise.all(Object.entries(local).map(async ([name, target]) => {
    await symlink(target, path.join(scope, name), linkKind);
  }));
  build(path.join(root, 'provider/config.mts'));

  const consumerConfig = path.join(root, 'consumer/config.mts');

  build(consumerConfig);
  const consumerScripts = path.join(root, 'consumer/packs/BP/scripts');
  const installed = path.join(scope, 'api-provider');

  const portable = path.join(root, 'portable-provider');

  await cp(path.join(root, 'provider/dist/api'), portable, { recursive: true });
  await cp(path.join(samples, 'api-package/package.json'), path.join(portable, 'package.json'));
  await rm(installed, { recursive: true, force: true });
  await symlink(portable, installed, linkKind);
  build(consumerConfig);

  for (const sample of ['standalone', 'handover']) {
    const source = await readFile(path.join(samples, 'api-package', sample + '.ts'), 'utf8');

    await writeFile(path.join(consumerScripts, 'main.ts'), source);
    build(consumerConfig);
  }

  const typeEntry = path.join(root, 'published-types.ts');

  await cp(path.join(samples, 'api-package/types.ts'), typeEntry);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([typeEntry], {
    strict: true, noEmit: true, skipLibCheck: true, types: [],
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  }));

  assert.deepEqual(diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), []);
});
