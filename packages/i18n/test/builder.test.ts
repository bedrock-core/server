import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from '../../../../builder/src/build.ts';
import { compileI18n, parseLang } from '../src/builder/index.ts';
import { run, setup } from './fixtures.ts';

const sourceDir = 'packs/resources/texts';
const declarations = '.bedrock-core/generated/i18n/resources';

async function put(root: string, name: string, content: string) {
  const file = join(root, name);

  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);

  return file;
}

const text = (root: string, name: string) => readFile(join(root, name), 'utf8');
const lang = async (root: string, locale: string) => parseLang(await text(root, 'dist/resources/texts/' + locale + '.lang'));

async function checkTypes(root: string, files: readonly string[]) {
  const tsconfig = await put(root, 'tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ESNext', strict: true, noEmit: true, module: 'Preserve', moduleResolution: 'Bundler', allowImportingTsExtensions: true },
    files: files.map(file => relative(root, file).replaceAll('\\', '/')),
  }));
  const compiler = fileURLToPath(import.meta.resolve('typescript/package.json'));
  const binary = JSON.parse(await readFile(compiler, 'utf8')).bin.tsc;
  const types = spawnSync(process.execPath, [join(dirname(compiler), binary), '-p', tsconfig], { encoding: 'utf8' });

  assert.equal(types.status, 0, types.stdout + types.stderr);
}

test('publishes the RP language catalog, positional templates, aliases and declarations', async (t) => {
  const root = await setup(t, 'i18n');
  const nativeText = await text(root, sourceDir + '/en_US.lang');
  const result = run(root, 'build', '--config', 'config.mts');

  assert.equal(result.status, 0, result.stderr);
  const english = await lang(root, 'en_US');
  const spanish = await lang(root, 'es_ES');

  assert.equal(english['pack.name'], 'Trailside Ranger Lodge');
  assert.equal(english['pack.description'], 'Trail supplies and ranger notices');
  assert.equal(english['ranger_lodge.counter.notice'], 'Trail supplies ? ask a ranger for help.');
  assert.equal(english['entity.ranger_lodge:ranger.name'], 'Park Ranger');
  assert.equal(spanish['ranger_lodge.counter.sale'], 'Se vendi? %2$s a %1$s.');
  assert.equal(spanish['ranger_lodge.counter.kits_other'], '%1$s equipos de monta?a');
  assert.deepEqual(JSON.parse(await text(root, 'dist/resources/texts/languages.json')), ['es_ES', 'en_US']);
  assert.deepEqual((await readdir(join(root, 'dist/resources/texts'))).sort(), ['en_US.lang', 'es_ES.lang', 'languages.json']);
  assert.match(await text(root, declarations + '/i18n.d.ts'), /@bedrock-core\/generated\/i18n\/resources/);
  assert.equal(await text(root, sourceDir + '/en_US.lang'), nativeText);
});

test('emits native namespaced entries from TypeScript-only locales', async (t) => {
  const root = await setup(t, 'i18n');

  await rm(join(root, sourceDir, 'en_US.lang'));
  await rm(join(root, sourceDir, 'languages.json'), { force: true });

  for (const [locale, name] of [['en_US', 'Park Ranger'], ['es_ES', 'Guardabosques']]) {
    const file = sourceDir + '/' + locale + '.ts';
    const source = await text(root, file);

    await put(root, file, source.replace('  pack:', `  vanilla: { entity: { 'ranger_lodge:ranger': { name: '${name}' } } },\n  pack:`));
  }

  const result = run(root, 'build', '--config', 'config.mts');

  assert.equal(result.status, 0, result.stderr);
  assert.equal((await lang(root, 'en_US'))['entity.ranger_lodge:ranger.name'], 'Park Ranger');
  assert.equal((await lang(root, 'es_ES'))['entity.ranger_lodge:ranger.name'], 'Guardabosques');
  assert.deepEqual(JSON.parse(await text(root, 'dist/resources/texts/languages.json')), ['en_US', 'es_ES']);
});

test('both authored and generated runtime imports use the same bundle and expose native .lang text', async (t) => {
  const root = await setup(t, 'i18n');

  const resource = JSON.parse(await text(root, 'packs/resources/manifest.json'));

  await put(root, 'config.mts', (await text(root, 'config.mts')).replace('      packs: {', [
    '      packs: {',
    '        gameplay: { input: \'packs/gameplay\', output: \'dist/gameplay\' },',
  ].join('\n')));
  await put(root, 'package.json', '{"type":"module"}');
  await put(root, 'packs/gameplay/manifest.json', JSON.stringify({
    format_version: 3, namespace: resource.namespace,
    header: { ...resource.header, uuid: 'b1d3deef-d618-46ca-8c37-167c793e197f' },
    modules: [{ type: 'script', language: 'javascript', entry: 'scripts/main.ts', uuid: '8628e559-3f70-4bd0-9e03-b4d08cb2f283' }],
    dependencies: [{ uuid: resource.header.uuid, version: resource.header.version }],
  }));
  await put(root, 'packs/gameplay/scripts/main.ts', [
    'import { i18n } from \'../../resources/texts/index.mts\';',
    'import scoped from \'@bedrock-core/generated/i18n/resources\';',
    'import bundle from \'@bedrock-core/generated/i18n\';',
    'export const same = scoped === bundle && bundle === i18n.bundle;',
    'export const message = i18n.forLocale(\'es_ES\').t($ => $.pack.name);',
    'export const label = bundle.extra.en_US[\'entity.ranger_lodge:ranger.name\'];',
  ].join('\n'));
  const success = run(root, 'build', '--config', 'config.mts');

  assert.equal(success.status, 0, success.stderr);
  const file = join(root, 'dist/gameplay/scripts/main.js');
  const first = await import(pathToFileURL(file).href);

  assert.equal(first.same, true);
  assert.equal(first.message, 'Refugio de guardabosques');
  assert.equal(first.label, 'Park Ranger');

  await put(root, 'config.mts', (await text(root, 'config.mts')).replace('i18n()', 'i18n({ client: false, types: false })'));
  const runtimeOnly = run(root, 'build', '--config', 'config.mts');

  assert.equal(runtimeOnly.status, 0, runtimeOnly.stderr);
  await assert.rejects(access(join(root, 'dist/resources/texts/es_ES.lang')), { code: 'ENOENT' });
  await assert.rejects(access(join(root, declarations)), { code: 'ENOENT' });
  const second = await import(pathToFileURL(file).href + '?runtime-only');

  assert.equal(second.message, 'Refugio de guardabosques');
});

test('ships library and vanilla keys with typed selectors, override validation and a shared vanilla cache', async (t) => {
  const root = await setup(t, 'i18n');

  await put(root, 'package.json', '{"type":"module","devDependencies":{"wayfinding":"1","lodge-notices":"1"}}');
  await put(root, 'node_modules/wayfinding/package.json', '{"dependencies":{"trail-signs":"1"}}');

  for (const [name, messages] of [
    ['trail-signs', { greeting: 'Follow the signs, {{name}}.' }],
    ['lodge-notices', { closing: 'The lodge is closed.' }],
  ] as const) {
    await put(root, 'node_modules/' + name + '/package.json', JSON.stringify({
      type: 'module', exports: { './i18n/*': './i18n/*.ts' },
      bedrockCore: { i18n: { dir: 'i18n', namespace: 'trail' } },
    }));
    await put(root, 'node_modules/' + name + '/i18n/en_US.ts', 'export default ' + JSON.stringify(messages) + ' as const;');
  }

  await put(root, sourceDir + '/en_US.ts', (await text(root, sourceDir + '/en_US.ts')).replace('  pack:', [
    '  trail: { greeting: \'Ask a ranger, {{name}}.\' },',
    '  vanilla: { item: { apple: { name: \'Trail snack\' } } },',
    '  pack:',
  ].join('\n')));
  await put(root, sourceDir + '/index.mts', (await text(root, sourceDir + '/index.mts'))
  + '\nexport const apple = () => i18n.key($ => $.vanilla.item.apple.name);\n');
  const config = await put(root, 'config.mts', (await text(root, 'config.mts')).replace('i18n()', 'i18n({ vanilla: true, vanillaLangUrlTemplate: \'https://example.invalid/{locale}.lang\' })'));
  const requests: string[] = [];

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);

    return url.includes('en_US')
      ? new Response('item.apple.name=Apple\nitem.carrot=Carrots\nitem.carrot.name=Carrot\nunused.key=Unused\n')
      : new Response('', { status: 404 });
  });
  const first = await build({ config });

  assert.equal(first.compilations.filter(({ id }) => id.startsWith('template:resources:')).length, 1);
  assert.equal((await lang(root, 'en_US'))['ranger_lodge.trail.greeting'], 'Ask a ranger, %1$s.');
  assert.equal((await lang(root, 'es_ES'))['ranger_lodge.trail.greeting'], 'Follow the signs, %1$s.');
  assert.equal((await lang(root, 'es_ES'))['ranger_lodge.trail.closing'], 'The lodge is closed.');
  assert.equal((await lang(root, 'en_US'))['item.apple.name'], 'Trail snack');
  assert.equal((await lang(root, 'es_ES'))['item.apple.name'], undefined);
  const vanilla = await text(root, declarations + '/vanilla.d.ts');

  assert.match(vanilla, /readonly 'unused'/);
  assert.match(vanilla, /} & string;/);

  const consumer = await put(root, 'typed.ts', [
    'import { i18n } from \'./packs/resources/texts/index.mts\';',
    'import bundle from \'@bedrock-core/generated/i18n\';',
    'i18n.key($ => $.trail.closing);',
    'i18n.t($ => $.counter.sale, { player: \'Alex\', item: \'Map\' });',
    'i18n.key($ => $.vanilla.item.apple.name);',
    '// @ts-expect-error Interpolation arguments are checked.',
    'i18n.t($ => $.trail.greeting, { other: \'Alex\' });',
    '// @ts-expect-error Vanilla keys are checked.',
    'i18n.key($ => $.vanilla.item.pear.name);',
    'type Sale = NonNullable<typeof bundle.resources>[\'counter\'][\'sale\'];',
    'const sale: Sale = \'{{player}} bought {{item}}.\';',
    '// @ts-expect-error Generated bundles preserve literal templates.',
    'const wrong: Sale = \'Other\';',
  ].join('\n'));
  const files = [consumer, ...(await readdir(join(root, declarations))).map(file => join(root, declarations, file))];

  await checkTypes(root, files);

  const standalone = await compileI18n({ root, sourceDir, namespace: 'ranger_lodge', client: false, types: false,
    packs: [{ kind: 'resource', path: 'packs/resources' }], vanilla: true,
    vanillaLangUrlTemplate: 'https://example.invalid/{locale}.lang' });

  assert.equal(standalone.bundle?.locales.en_US['vanilla.item.apple.name'], 'Trail snack');
  assert.equal(standalone.bundle?.locales.es_ES['vanilla.item.apple.name'], 'Apple');
  assert.equal(standalone.bundle?.locales.en_US['vanilla.unused.key'], undefined);
  assert.equal(requests.filter(url => url.includes('en_US')).length, 1);
  await put(root, 'node_modules/lodge-notices/i18n/en_US.ts', 'export default { greeting: "Conflict" };');
  const before = await text(root, 'dist/resources/texts/en_US.lang');

  await assert.rejects(build({ config }), /different values by lodge-notices, trail-signs/);
  assert.equal(await text(root, 'dist/resources/texts/en_US.lang'), before);
});

test('localized resource packs share downloads and use one typed vanilla extension', async (t) => {
  const root = await setup(t, 'i18n');

  await cp(join(root, 'packs/resources'), join(root, 'packs/annex'), { recursive: true });
  const manifest = JSON.parse(await text(root, 'packs/annex/manifest.json'));

  manifest.namespace = 'lodge_annex';
  manifest.header.uuid = 'c18db361-be4c-4470-9c4c-f03326e491cb';
  manifest.modules[0].uuid = '8814f779-0ac5-4e31-bb5c-9727dc581cf3';
  await put(root, 'packs/annex/manifest.json', JSON.stringify(manifest));
  const config = await put(root, 'config.mts', (await text(root, 'config.mts'))
    .replace('resources: { input: \'packs/resources\', output: \'dist/resources\' },',
      'resources: { input: \'packs/resources\', output: \'dist/resources\' },\n        annex: { input: \'packs/annex\', output: \'dist/annex\' },')
    .replace('i18n()', 'i18n({ vanilla: true, vanillaLangUrlTemplate: \'https://example.invalid/{locale}.lang\' })'));
  const requests = t.mock.method(globalThis, 'fetch', async () => new Response('item.map.name=Map\n'));

  await build({ config });
  assert.equal(requests.mock.callCount(), 2);
  const generated = join(root, '.bedrock-core/generated/i18n');
  const types = (await readdir(generated, { recursive: true })).filter(file => file.endsWith('.d.ts'));

  assert.equal(types.length, 6);
  await checkTypes(root, types.map(file => join(generated, file)));
});

test('standalone compiles async locale modules and imported JSON and preserves previous outputs on strict failure', async (t) => {
  const root = await setup(t, 'i18n');

  await rm(join(root, sourceDir, 'index.mts'));
  await put(root, sourceDir + '/phrases.json', '{ // Supply counter label\n "title": "Trail supplies"\n}');
  await put(root, sourceDir + '/en_US.ts', [
    'import { basename } from \'node:path\';',
    'import phrases from \'./phrases.json\';',
    'export default Promise.resolve({ counter: { ...phrases, location: basename(\'/trail/lodge\') } });',
  ].join('\n'));
  await rm(join(root, sourceDir, 'es_ES.ts'));
  await put(root, sourceDir + '/es_ES.json', JSON.stringify({ counter: { title: 'Suministros', location: 'refugio' } }));
  const options = { root, sourceDir, namespace: 'ranger_lodge', packs: [{ kind: 'resource' as const, path: 'packs/resources' }] };
  const old = await compileI18n(options);

  assert.equal(old.bundle?.locales.en_US['counter.location'], 'lodge');
  assert.equal(old.bundle?.locales.es_ES['counter.title'], 'Suministros');
  assert.ok(old.inputs.includes(join(root, sourceDir, 'phrases.json')));
  const previous = await readFile(old.bundlePath!, 'utf8');
  const english = await text(root, sourceDir + '/en_US.lang');

  await put(root, sourceDir + '/es_ES.json', JSON.stringify({ counter: { misplaced: 'Incorrecto' } }));
  await assert.rejects(compileI18n(options), /keys missing[\s\S]*no en_US counterpart/);
  assert.equal(await readFile(old.bundlePath!, 'utf8'), previous);
  assert.equal(await text(root, sourceDir + '/en_US.lang'), english);
  const loose = await compileI18n({ ...options, strict: false });

  assert.deepEqual(loose.bundle?.locales.es_ES, loose.bundle?.locales.en_US);
  assert.equal(loose.warnings.length, 2);
});

test('validates keys, interpolation, plural forms, nesting and fallback locale before writing', async (t) => {
  const root = await setup(t, 'i18n');

  await rm(join(root, sourceDir, 'index.mts'));
  await rm(join(root, sourceDir, 'es_ES.ts'));
  const options = { root, sourceDir, namespace: 'ranger_lodge' };
  const badResources = [
    [{ 'bad.key': 'value' }, /segment/],
    [{ title: 9 }, /values must be strings/],
    [{ title: 'New\nline' }, /one line/],
    [{ kits_one: '{{count}} kit' }, /requires its _other/],
    [{ title: '$t(absent)' }, /unknown key/],
    [{ title: '$t(welcome)', welcome: '$t(title)' }, /circular/],
  ] as const;

  for (const [value, expected] of badResources) {
    await put(root, sourceDir + '/en_US.ts', 'export default ' + JSON.stringify(value) + ';');
    await assert.rejects(compileI18n(options), expected);
  }

  await put(root, sourceDir + '/en_US.ts', 'export default { welcome: "Hello {{name}}" };');
  await put(root, sourceDir + '/es_ES.ts', 'export default { welcome: "Hola {{other}}" };');
  await assert.rejects(compileI18n(options), /interpolation variables must match/);
  await rm(join(root, sourceDir, 'en_US.ts'));
  await assert.rejects(compileI18n({ ...options, strict: false }), /en_US has no resource module/);
  await assert.rejects(access(join(root, '.bedrock-core/generated/i18n')), { code: 'ENOENT' });
});
