import { Runtime } from '@bedrock-core/server-runtime';
import { registerLoot, type LootData } from '@bedrock-core/server-runtime/loot';
import { EntityDamageCause, GameMode, system, world, type Entity } from '@minecraft/server';
import { register, spawnSimulatedPlayer, type Test } from '@minecraft/server-gametest';
import { testManifest } from './manifest';

const reward: LootData = {
  modifiers: [{
    id: 'herder:reward',
    target: { source: 'entity_death', entity: 'minecraft:cow' },
    conditions: [{ condition: 'core:entity_has_tag', tag: 'core_fixture:herd' }],
    pools: [{ entries: [{ type: 'item', name: 'minecraft:diamond' }] }],
  }],
};

async function mobBonuses(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const override = world.getLootTableManager().getLootTable('core_fixture_override/cattle');
  const spot = test.worldLocation({ x: 2, y: 2, z: 2 });
  const nearby = { location: spot, maxDistance: 5 };
  const floor = dimension.getBlock({ ...spot, y: spot.y - 1 })!;
  const previous = floor.permutation;
  const originalRule = world.gameRules.doMobLoot;
  const player = spawnSimulatedPlayer({ ...spot, dimension }, 'HerdKeeper', GameMode.Survival);
  const publisher = new Runtime();
  const native = new Set<string>();
  const entities = (): Entity[] => dimension.getEntities(nearby).filter(entity => entity.typeId === 'minecraft:item' || entity.typeId === 'minecraft:xp_orb');
  const existing = new Set(entities().map(entity => entity.id));
  const drops = (): Entity[] => entities().filter(entity => !existing.has(entity.id));
  let cow: Entity | undefined;
  const listener = world.afterEvents.entityItemDrop.subscribe(({ entity, items }) => {
    if (entity.id === cow?.id) { items.forEach(item => native.add(item.id)); }
  });

  try {
    world.gameRules.doMobLoot = true;
    floor.setType('minecraft:stone');
    player.teleport({ ...spot, x: spot.x + 12 });
    const manifest = { ...testManifest('herder', 'Herd rewards'), dependencies: [] };
    const { loot } = publisher.register({ manifest, loot: registerLoot({}) });

    await system.waitTicks(85);

    for (const phase of ['baseline', 'published', 'withdrawn', 'restored'] as const) {
      const enabled = phase === 'published' || phase === 'restored';

      if (phase !== 'baseline') {
        loot.replace(enabled ? reward : {});
        await system.waitTicks(45);
      }

      native.clear();
      cow = dimension.spawnEntity('minecraft:cow', { ...spot, x: spot.x + 0.5, z: spot.z + 0.5 }, { spawnEvent: 'minecraft:spawn_adult' });

      if (phase !== 'baseline') { cow.addTag('core_fixture:herd'); }

      test.assert(cow.applyDamage(100, { cause: EntityDamageCause.entityAttack, damagingEntity: player }), 'Player killed the cow');
      await system.waitTicks(32);
      const found = drops();
      const items = found.flatMap(entity => entity.getComponent('item')?.itemStack ?? []);
      const count = (id: string): number => items.reduce((total, item) => total + (item.typeId === 'minecraft:' + id ? item.amount : 0), 0);
      const detail = phase + ' dropped ' + items.map(item => item.typeId + ' x' + item.amount).join(', ');

      if (override) {
        test.assert(count('beef') === 0 && count('bread') === 2 && items.some(item => item.nameTag === 'Herd ration'), 'Pack override: ' + detail);
      } else {
        test.assert(count('beef') >= 1 && count('beef') <= 3, 'Native beef: ' + detail);
      }

      test.assert(native.size > 0 && [...native].every(id => found.some(entity => entity.id === id)), 'Native item entities survived: ' + detail);
      test.assert(found.some(entity => entity.typeId === 'minecraft:xp_orb'), 'Native experience: ' + detail);
      test.assert(count('emerald') === Number(phase !== 'baseline') && count('diamond') === Number(enabled), 'One reward per active rule: ' + detail);

      for (const entity of found) { entity.remove(); }
    }
  } finally {
    world.afterEvents.entityItemDrop.unsubscribe(listener);
    publisher.stop();
    player.disconnect();
    world.gameRules.doMobLoot = originalRule;

    if (cow?.isValid) { cow.remove(); }

    for (const entity of drops()) { entity.remove(); }

    floor.setPermutation(previous);
  }
}

register('core_loot', 'mob_bonuses', (test) => {
  void mobBonuses(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').batch('mob_bonuses').maxTicks(500);
