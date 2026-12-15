import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const fixture = fileURLToPath(new URL('./fixtures/api/', import.meta.url));
const dependencies = fileURLToPath(new URL('../../../node_modules/', import.meta.url));
const cli = fileURLToPath(new URL('./cli.ts', import.meta.resolve('@bedrock-core/builder')));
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

async function installedConsumer(root: string, name: string, provider: string): Promise<string> {
  const project = path.join(root, name);
  const scope = path.join(project, 'node_modules', '@fixture');

  await cp(path.join(fixture, 'consumer'), project, { recursive: true });
  await mkdir(scope, { recursive: true });
  await Promise.all(['@bedrock-core', '@minecraft'].map(async (scope) => {
    await symlink(path.join(dependencies, scope), path.join(project, 'node_modules', scope), linkKind);
  }));
  await symlink(provider, path.join(scope, 'trading'), linkKind);

  return project;
}

test('build emits the provider and a portable npm client with independently usable types and shared values', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bedrock-core-server-api-'));

  t.after(() => rm(root, { force: true, recursive: true }));
  const provider = path.join(root, 'provider');
  const config = path.join(provider, 'config.mts');
  const packageFile = path.join(provider, 'package.json');

  await cp(path.join(fixture, 'provider'), provider, { recursive: true });
  await symlink(dependencies, path.join(provider, 'node_modules'), linkKind);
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

  build(path.join(local, 'config.mts'));
  const localBundle = await readFile(path.join(local, 'dist/client/scripts/main.js'), 'utf8');

  assert.match(localBundle, /fixture_trading/);
  assert.doesNotMatch(localBundle, /Trade declined/);

  const portable = path.join(root, 'portable');

  await cp(artifact, path.join(portable, 'dist/api'), { recursive: true });
  await cp(packageFile, path.join(portable, 'package.json'));
  await symlink(dependencies, path.join(portable, 'node_modules'), linkKind);
  const consumer = await installedConsumer(root, 'package-consumer', portable);
  const options = {
    strict: true, noEmit: true, skipLibCheck: true,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  };
  const consumerEntry = path.join(consumer, 'packs/BP/scripts/main.ts');
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([consumerEntry, path.join(consumer, 'public-types.ts')], options));

  assert.deepEqual(diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), []);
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

test('builds the GameTest API projects against authored and packaged providers', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bedrock-core-api-gametest-'));

  t.after(() => rm(root, { force: true, recursive: true }));
  const samples = fileURLToPath(new URL('./fixtures/gametest/', import.meta.url));

  await cp(path.join(samples, 'api'), root, { recursive: true });

  const scope = path.join(root, 'node_modules/@bedrock-core');

  await mkdir(scope, { recursive: true });
  await symlink(path.join(dependencies, '@minecraft'), path.join(root, 'node_modules/@minecraft'), linkKind);
  const local = {
    'api-provider': path.join(root, 'provider'),
    'api-optional': path.join(root, 'optional'),
    'observable': path.join(dependencies, '@bedrock-core/observable'),
    'server-runtime': path.join(dependencies, '@bedrock-core/server-runtime'),
    'server-plugin': path.join(dependencies, '@bedrock-core/server-plugin'),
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
