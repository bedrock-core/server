import { BlockPermutation, GameMode, ItemStack, system, world, type Entity } from '@minecraft/server';
import { register, spawnSimulatedPlayer, type Test } from '@minecraft/server-gametest';

async function componentBreaks(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const spot = test.worldLocation({ x: 2, y: 2, z: 2 });
  const standing = { ...spot, x: spot.x + 3 };
  const block = dimension.getBlock(spot)!;
  const owned = 'core_fixture:loot_ore';
  const peer = 'core_fixture_peer:charged_ore';
  const charged = BlockPermutation.resolve(owned, { 'core_fixture:charged': true });
  const plain = BlockPermutation.resolve(owned, { 'core_fixture:charged': false });
  const nearby = { type: 'minecraft:item', location: spot, maxDistance: 3 };
  const existing = new Set(dimension.getEntities(nearby).map(entity => entity.id));
  const drops = (): Entity[] => dimension.getEntities(nearby).filter(entity => !existing.has(entity.id));

  dimension.getBlock({ ...standing, y: standing.y - 1 })!.setType('minecraft:stone');
  dimension.getBlock({ ...spot, y: spot.y - 1 })!.setType('minecraft:stone');
  const miner = spawnSimulatedPlayer({ ...standing, dimension }, 'TraitMiner', GameMode.Survival);
  let cancel = true;
  let attempts = 0;
  let completed = 0;
  const before = world.beforeEvents.playerBreakBlock.subscribe((event) => {
    if (event.player.id === miner.id) {
      attempts++;

      if (cancel) { event.cancel = true; }
    }
  });
  const after = world.afterEvents.playerBreakBlock.subscribe((event) => { if (event.player.id === miner.id) { completed++; } });

  try {
    await system.waitTicks(85);
    miner.setItem(new ItemStack('minecraft:iron_pickaxe'), 0, true);
    block.setPermutation(charged);
    await system.waitTicks(3);
    test.assert(miner.breakBlock(spot), 'Started mining the charged permutation');

    for (let tick = 0; tick < 40 && !attempts; tick++) { await system.waitTicks(1); }

    miner.stopBreakingBlock();
    await system.waitTicks(4);
    test.assert(attempts > 0 && completed === 0 && block.typeId === owned && !drops().length, 'A cancelled break awarded nothing');
    cancel = false;

    for (const [permutation, tool, bonus] of [
      [plain, 'minecraft:iron_pickaxe', 0], [charged, 'minecraft:iron_pickaxe', 1],
      [BlockPermutation.resolve(peer), 'minecraft:iron_pickaxe', 1], [charged, 'minecraft:stick', 0],
    ] as const) {
      const last = completed;

      block.setPermutation(permutation);
      miner.setItem(new ItemStack(tool), 0, true);
      await system.waitTicks(3);
      test.assert(miner.breakBlock(spot), 'Started mining ' + permutation.type.id);

      for (let tick = 0; tick < 65 && completed === last; tick++) { await system.waitTicks(1); }

      miner.stopBreakingBlock();
      await system.waitTicks(5);
      const crystals = drops().map(entity => entity.getComponent('item')!.itemStack).filter(item => item.typeId === 'core_fixture_peer:focus_crystal');

      test.assert(completed === last + 1 && crystals.reduce((sum, item) => sum + item.amount, 0) === bonus
        && crystals.every(item => item.nameTag === 'Charged shard'), 'Expected ' + bonus + ' named crystals for ' + permutation.type.id + ' with ' + tool + ', got ' + crystals.map(item => item.nameTag));

      for (const item of drops()) { item.remove(); }
    }
  } finally {
    world.beforeEvents.playerBreakBlock.unsubscribe(before);
    world.afterEvents.playerBreakBlock.unsubscribe(after);
    miner.disconnect();

    for (const item of drops()) { item.remove(); }
  }
}

register('core_loot', 'component_breaks', (test) => {
  void componentBreaks(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').maxTicks(430);

async function offspring(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const spot = test.worldLocation({ x: 1, y: 2, z: 1 });
  const spawn = { x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 };
  const nearby = { type: 'minecraft:item', location: spawn, maxDistance: 3 };
  const existing = new Set(dimension.getEntities(nearby).map(entity => entity.id));
  const drops = (): Entity[] => dimension.getEntities(nearby).filter(entity => !existing.has(entity.id));

  // Keep scattered rewards on the fixture floor while the death drops settle.
  for (let x = 0; x < 3; x++) {
    for (let z = 0; z < 3; z++) {
      dimension.getBlock(test.worldLocation({ x, y: 1, z }))!.setType('minecraft:stone');
    }
  }

  await system.waitTicks(85);

  for (const [type, spawnEvent, bonus] of [
    ['minecraft:pig', 'minecraft:spawn_adult', 0], ['minecraft:pig', 'minecraft:entity_born', 1],
    ['core_fixture:loot_subject', 'core_fixture:born', 1],
  ] as const) {
    const mob = dimension.spawnEntity(type, spawn, { spawnEvent });
    const rare = type === 'core_fixture:loot_subject';

    try {
      mob.addTag('core_fixture:component_reward');

      if (rare) { mob.nameTag = 'Rare offspring'; }

      await system.waitTicks(2);
      test.assert(mob.isValid, 'The fixture mob remained loaded after ' + spawnEvent + ' on ' + type);
      test.assert(mob.hasComponent('minecraft:is_baby') === Boolean(bonus), 'Spawned the requested age for ' + type);
      test.assert(mob.kill(), 'Killed the tagged ' + type);
      await system.waitTicks(24);
      const rewards = drops().map(entity => entity.getComponent('item')!.itemStack)
        .filter(item => item.nameTag === 'Offspring reward' || item.nameTag === 'Rare offspring');
      const expectedType = rare ? 'minecraft:diamond' : 'minecraft:emerald';
      const expectedName = rare ? 'Rare offspring' : 'Offspring reward';

      test.assert(rewards.reduce((count, item) => count + item.amount, 0) === bonus
        && rewards.every(item => item.typeId === expectedType && item.nameTag === expectedName),
      'Expected the matching offspring reward from ' + type + ', got ' + rewards.map(item => item.typeId + '/' + item.nameTag));
    } finally {
      if (mob.isValid) { mob.remove(); }

      for (const item of drops()) { item.remove(); }
    }
  }
}

register('core_loot', 'component_deaths', (test) => {
  void offspring(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').batch('component_deaths').maxTicks(220);
