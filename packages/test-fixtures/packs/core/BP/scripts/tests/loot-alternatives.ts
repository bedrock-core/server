import { getLoot, type LootContext } from '@bedrock-core/server-runtime/loot';
import { system, world, type ItemStack } from '@minecraft/server';
import { register, type Test } from '@minecraft/server-gametest';
import { comparisonTarget, directory } from '../../../../../src/loot-alternatives.ts';

type Roll = () => ItemStack[];
const sampleSize = 10_000;

function bedrock(name: string): Roll {
  const manager = world.getLootTableManager();
  const table = manager.getLootTable(directory + name);

  if (!table) { throw new Error('Missing loot comparison table ' + name); }

  return () => {
    const items = manager.generateLootFromTable(table);

    if (!items) { throw new Error('Bedrock could not roll ' + name); }

    return items;
  };
}

function scripted(name: string, context: LootContext = {}): Roll {
  const loot = getLoot()!;
  const path = 'script_' + name;
  const raw = bedrock(path)();

  if (raw.length !== 1 || raw[0].typeId !== 'minecraft:paper' || !raw[0].getLore()[0]?.includes('/roll/')) {
    throw new Error('Builder did not route ' + name + ' through scripted pool selection');
  }

  return () => loot.roll('core_fixture:' + directory + path, context);
}

function evaluators(name: string): [string, Roll][] {
  const rolls: [string, Roll][] = [['control', bedrock('control_' + name)], ['script', scripted(name)]];

  if (comparisonTarget.nativeFormat) { rolls.push(['native', bedrock('native_' + name)]); }

  return rolls;
}

function signature(items: ItemStack[]): string {
  return JSON.stringify(items.map(item => ({
    id: item.typeId, count: item.amount, name: item.nameTag, lore: item.getLore(),
    enchantments: (item.getComponent('enchantable')?.getEnchantments() ?? []).map(e => e.type.id + '/' + e.level).sort(),
  })));
}

function deterministic(test: Test): void {
  for (const [name, type, amount] of [
    ['ordered', 'diamond', 2], ['fallback', 'emerald', 1], ['exhausted', '', 0], ['parent_gate', '', 0],
    ['empty_winner', '', 0], ['empty_table', '', 0], ['nested', 'gold_ingot', 1], ['nested_fallback', 'emerald', 1],
    ['repeated', 'diamond', 8], ['metadata', 'iron_sword', 1],
  ] as const) {
    let expected: string | undefined;

    for (const [source, roll] of evaluators(name)) {
      const items = roll();
      const actual = signature(items);
      const detail = name + ' (' + source + ') ' + actual;

      test.assert(items.every(item => item.typeId === 'minecraft:' + type)
        && items.reduce((total, item) => total + item.amount, 0) === amount, detail);

      if (name === 'metadata') {
        test.assert(items[0].nameTag === 'Prize' && items[0].getLore().join('|') === 'First|Second'
          && items[0].getComponent('enchantable')?.getEnchantment('sharpness')?.level === 2, detail);
      }

      expected ??= actual;
      test.assert(actual === expected, detail + ' expected ' + expected);
    }
  }

  for (const eligible of [true, false]) {
    const result = scripted('custom', { entityTags: eligible ? ['winner'] : [], entityName: 'Prize' })();
    const control = bedrock(eligible ? 'control_metadata' : 'control_fallback')();

    test.assert(signature(result) === signature(control), 'Custom branch ' + eligible + ' produced ' + signature(result));
  }
}

async function weighted(test: Test): Promise<void> {
  const sources = evaluators('weighted').map(([name, roll]) => ({ name, roll, diamonds: 0 }));
  const script = sources.find(source => source.name === 'script')!;

  for (let i = 0; i < sampleSize; i++) {
    if (i % 100 === 0) { await system.waitTicks(1); }

    for (const source of sources) {
      const items = source.roll();

      if (items.length !== 1 || items[0].amount !== 1 || !['minecraft:diamond', 'minecraft:coal'].includes(items[0].typeId)) {
        throw new Error(source.name + ' unexpected weighted result at roll ' + i + ': ' + signature(items));
      }

      if (items[0].typeId === 'minecraft:diamond') { source.diamonds++; }
    }
  }

  // Independent binomial samples. Six standard deviations keep chance failures rare in CI.
  const expected = sampleSize * 0.75;
  const tolerance = 6 * Math.sqrt(sampleSize * 0.75 * 0.25);
  const counts = sources.map(source => source.name + '=' + source.diamonds).join(', ');

  console.info('[loot alternatives] diamonds per ' + sampleSize + ' rolls, ' + counts);

  for (const source of sources) {
    test.assert(Math.abs(source.diamonds - expected) <= tolerance, 'Expected 3:1 diamond to coal weights, ' + counts);

    if (source !== script) {
      test.assert(Math.abs(source.diamonds - script.diamonds) <= Math.SQRT2 * tolerance, 'Different weighted distributions, ' + counts);
    }
  }
}

register('core_loot', 'alternatives', (test) => {
  deterministic(test);
  test.succeed();
}).structureName('core:empty').tag('core_loot').tag('loot_alternatives');

register('core_loot', 'alternatives_weighted', (test) => {
  void weighted(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').tag('loot_alternatives').batch('alternatives_weighted').maxTicks(400);
