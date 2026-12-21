import { EntityDamageCause, EnchantmentType, GameMode, ItemStack, world, type Entity } from '@minecraft/server';
import { register, spawnSimulatedPlayer, type Test } from '@minecraft/server-gametest';

async function nativeReference(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const position = test.worldLocation({ x: 2, y: 2, z: 2 });
  const player = spawnSimulatedPlayer({ ...position, dimension, x: position.x + 12 }, 'NativeLoot', GameMode.Survival);
  const previous = world.gameRules.doMobLoot;
  const loot = { type: 'minecraft:item', location: position, maxDistance: 6 };
  const existing = new Set(dimension.getEntities(loot).map(item => item.id));
  const drops = (): Entity[] => dimension.getEntities(loot).filter(item => !existing.has(item.id));

  async function kill(tag: string, playerKill: boolean): Promise<number> {
    const bat = dimension.spawnEntity('minecraft:bat', position);

    bat.addTag('core_fixture:native_loot_' + tag);

    if (playerKill) {
      test.assert(bat.applyDamage(20, { cause: EntityDamageCause.entityAttack, damagingEntity: player }), 'Player killed bat');
    } else { bat.kill(); }

    await test.idle(8);
    let amount = 0;

    for (const entity of drops()) {
      const item = entity.getComponent('item')?.itemStack;

      if (item?.typeId === 'minecraft:phantom_membrane') { amount += item.amount; }

      entity.remove();
    }

    return amount;
  }

  try {
    world.gameRules.doMobLoot = true;
    await test.idle(85);
    const sword = new ItemStack('minecraft:diamond_sword');

    player.setItem(sword, 0, true);
    let normal = 0;

    for (let i = 0; i < 24; i++) {
      const count = await kill('direct', true);

      test.assert(count <= 1, 'Direct reference respects native base count');
      normal += count;
    }

    test.assert(normal > 0 && normal < 24, 'Direct reference retains phantom drop chance');
    player.setItem(new ItemStack('minecraft:stick'), 0, true);

    for (let i = 0; i < 8; i++) {
      test.assert(await kill('nested', true) === 0, 'Nested native table tool filter rejects the wrong tool');
    }

    sword.getComponent('enchantable')?.addEnchantment({ type: new EnchantmentType('looting'), level: 3 });
    player.setItem(sword, 0, true);
    let bonus = false;

    for (let i = 0; i < 24; i++) {
      const count = await kill('nested', true);

      test.assert(count <= 4, 'Nested reference respects Looting III maximum');
      bonus ||= count > 1;
    }

    test.assert(bonus, 'Nested native reference carries Looting III');

    for (let i = 0; i < 8; i++) {
      test.assert(await kill('direct', false) === 0, 'Non-player death does not satisfy native condition');
    }

    world.gameRules.doMobLoot = false;

    for (let i = 0; i < 8; i++) {
      test.assert(await kill('nested', true) === 0, 'Mob loot gamerule suppresses the native reference');
    }
  } finally {
    player.disconnect();
    world.gameRules.doMobLoot = previous;

    for (const entity of drops()) { entity.remove(); }
  }
}

register('core_loot', 'native_table_reference', (test) => {
  void nativeReference(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').tag('native_loot_reference').batch('native_loot_reference').maxTicks(800);
