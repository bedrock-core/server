import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { comparisonTables, directory } from '../../test-fixtures/src/loot-alternatives.ts';
import { run, setup } from './fixtures.ts';

test('projects loot per behavior pack with private inputs and registration in the authored entry', async (t) => {
  const root = await setup(t, 'server-loot');
  const output = join(root, 'dist');
  const file = (path: string): Promise<string> => readFile(join(output, path), 'utf8');
  const built = run(root, 'build');

  assert.equal(built.status, 0, built.stderr);

  const native = JSON.parse(await file('ranger/loot_tables/rewards/sentinel.json'));

  assert.ok(native.pools[0].entries[0].functions.some((entry: { function: string }) => entry.function === 'specific_enchants'));
  assert.match(JSON.stringify(native), /@bedrock-core\/loot\//);
  assert.doesNotMatch(JSON.stringify(native), /ranger:inscribe/);
  const ranger = await file('ranger/scripts/main.js');
  const workshop = await file('workshop/scripts/main.js');

  assert.match(ranger, /ranger:patrol_bonus/);
  assert.match(ranger, /ranger:on_patrol/);
  assert.match(ranger, /ranger:inscribe/);
  assert.match(ranger, /ranger-entry/);
  assert.match(ranger, /export \{ .* as default \}/);
  const installsLoot = ranger.indexOf('registerGeneratedPackLoot(' + JSON.stringify('ranger'));

  assert.ok(installsLoot >= 0 && installsLoot < ranger.indexOf('core.register('));
  assert.doesNotMatch(ranger, /workshop:rewards\/tools/);
  assert.match(workshop, /workshop:rewards\/tools/);
  assert.doesNotMatch(workshop, /ranger:patrol_bonus/);
  const transfer = await file('ranger/entities/ranger/__core_loot_transfer_v1.json');

  assert.match(transfer, /ranger:__core_loot_transfer_v1/);
  await assert.rejects(file('workshop/entities/workshop/__core_loot_transfer_v1.json'), { code: 'ENOENT' });

  assert.deepEqual(await readdir(join(output, 'outpost')), ['loot_tables', 'manifest.json']);
  assert.match(await file('outpost/loot_tables/chests/supplies.json'), /minecraft:bread/);

  for (const path of ['ranger/loot_tables/modifiers/patrol_bonus.json', 'ranger/loot_tables/predicates/on_patrol.json']) {
    await assert.rejects(file(path), { code: 'ENOENT' });
  }

  const warm = run(root, 'build');

  assert.equal(warm.status, 0, warm.stderr);
  const reused: { id: string; status: string }[] = JSON.parse(warm.stdout).compilations;

  assert.ok(reused.some(entry => entry.id === 'finalize:ranger:server' && entry.status === 'cached'));
  assert.equal(await file('ranger/scripts/main.js'), ranger);

  await rm(join(root, 'packs/Ranger/loot_tables/modifiers/patrol_bonus.ts'));
  const changed = run(root, 'build');

  assert.equal(changed.status, 0, changed.stderr);
  assert.doesNotMatch(await file('ranger/scripts/main.js'), /ranger:patrol_bonus/);
  assert.ok(JSON.parse(changed.stdout).compilations.some((entry: { id: string; status: string }) =>
    entry.id === 'finalize:workshop:server' && entry.status === 'cached'));
  assert.equal(await file('workshop/scripts/main.js'), workshop);
});

test('preserves native alternatives only for compatible tables with native eligibility', async (t) => {
  const root = await setup(t, 'server-loot');
  const input = join(root, 'packs/Ranger/loot_tables', directory);
  const output = join(root, 'dist/ranger/loot_tables', directory);
  const format_version = '1.27.0';
  const tables = comparisonTables({ nativeFormat: format_version });
  const child = { type: 'item', name: 'minecraft:emerald' };
  const explicit = { type: 'core:alternatives', children: [child] };
  const custom = { type: 'alternatives', children: [{ ...child, conditions: [{ condition: 'core:entity_has_tag', tag: 'winner' }] }] };
  const named = { type: 'alternatives', children: [{ ...child, functions: [{ function: 'core:copy_name', source: 'this' }] }] };

  await mkdir(input, { recursive: true });

  for (const { name, document } of tables) {
    await writeFile(join(input, name + '.json'), JSON.stringify(document));
  }

  await writeFile(join(input, 'mixed.json'), JSON.stringify({
    format_version,
    pools: [{ rolls: 1, entries: [{ type: 'alternatives', children: [child] }] },
      { rolls: 1, entries: [explicit] }, { rolls: 1, entries: [custom] }, { rolls: 1, entries: [named] }],
  }));
  const result = run(root, 'build');

  assert.equal(result.status, 0, result.stderr);

  for (const { name, document } of tables) {
    const projected = JSON.parse(await readFile(join(output, name + '.json'), 'utf8'));

    if (name.startsWith('script_')) {
      assert.match(JSON.stringify(projected), /@bedrock-core\/loot\/.*\/roll\/0/, name);
      assert.doesNotMatch(JSON.stringify(projected), /"children"/, name);
    } else {
      assert.deepEqual(projected, document, name);
    }
  }

  const { pools } = JSON.parse(await readFile(join(output, 'mixed.json'), 'utf8'));

  assert.deepEqual(pools[0].entries, [{ type: 'alternatives', children: [child] }]);
  assert.match(JSON.stringify(pools[1]), /@bedrock-core\/loot\/.*\/roll\/0/);
  assert.match(JSON.stringify(pools[2]), /@bedrock-core\/loot\/.*\/roll\/1/);
  assert.match(JSON.stringify(pools[3]), /@bedrock-core\/loot\/.*\/roll\/2/);
});

test('rejects invalid scripted chances and references before publishing mob modifiers', async (t) => {
  const root = await setup(t, 'server-loot');
  const file = join(root, 'packs/Ranger/loot_tables/predicates/on_patrol.json');

  for (const [term, expected] of [
    [{ condition: 'core:ref', id: 'ranger:other' }, /core:ref condition requires a namespaced 'name'/],
    [{ condition: 'random_chance', chance: -1 }, /'chance' between 0 and 1/],
    [{ condition: 'minecraft:random_chance_with_looting', chance: 0.2 }, /requires 'looting_multiplier'/],
    [{ condition: 'random_chance_with_looting', chance: 0.2, looting_multiplier: 'bad' }, /finite 'looting_multiplier'/],
  ] as const) {
    await writeFile(file, JSON.stringify({ id: 'ranger:on_patrol', conditions: [{ condition: 'core:not', term }] }));
    const result = run(root, 'build');

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
  }
});

test('rejects extended loot in data-only packs and preserves the published snapshot', async (t) => {
  const root = await setup(t, 'server-loot');
  const original = run(root, 'build');

  assert.equal(original.status, 0, original.stderr);
  const path = 'loot_tables/chests/supplies.json';
  const published = join(root, 'dist/outpost', path);
  const previous = await readFile(published, 'utf8');
  const authored = join(root, 'packs/Outpost', path);
  const data = JSON.parse(await readFile(authored, 'utf8'));

  await writeFile(authored, JSON.stringify({ ...data, id: 'outpost:supplies' }));
  const failed = run(root, 'build');

  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /outpost.*extended loot requires a scripted pack/);
  assert.equal(await readFile(published, 'utf8'), previous);
});

test('publishes native loot table paths inside scripted modifier entries', async (t) => {
  const root = await setup(t, 'server-loot');
  const modifier = join(root, 'packs/Ranger/loot_tables/modifiers/native_reference.json');
  const path = 'loot_tables/entities/phantom.json';
  const document = { id: 'ranger:native_reference', target: { source: 'entity_death', entity: 'minecraft:bat' },
    pools: [{ entries: [{ type: 'loot_table', name: path }] }] };

  await writeFile(modifier, JSON.stringify(document));
  const result = run(root, 'build');

  assert.equal(result.status, 0, result.stderr);
  const script = await readFile(join(root, 'dist/ranger/scripts/main.js'), 'utf8');

  assert.match(script, /loot_tables\/entities\/phantom\.json/);
  await assert.rejects(readFile(join(root, 'dist/ranger', path)), { code: 'ENOENT' });

  document.pools[0].entries[0].name = 'loot_tables/../phantom.json';
  await writeFile(modifier, JSON.stringify(document));
  const invalid = run(root, 'build');

  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /reference a named table or a supported native loot_tables/);
});
