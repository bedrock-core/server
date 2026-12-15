import { Direction, EnchantmentType, EntityDamageCause, GameMode, ItemStack, system, world, type Block, type BlockPermutation, type Entity, type Vector3 } from '@minecraft/server';
import { register, spawnSimulatedPlayer, type Test } from '@minecraft/server-gametest';
import { getLoot } from '@bedrock-core/server-runtime/loot';

const ore = 'core_fixture:loot_ore';

register('core_loot', 'peer_reference', (test) => {
  const manager = world.getLootTableManager();
  const parent = manager.getLootTable('core_fixture/peer_reference');

  if (!parent) {
    test.fail('Parent loot table was unavailable');

    return;
  }

  const items = manager.generateLootFromTable(parent) ?? [];

  test.assert(items.length === 2, 'The parent produced both deterministic entries');
  test.assert(items.some(item => item.typeId === 'minecraft:flint'), 'The local pool rolled');
  test.assert(items.some(item => item.typeId === 'minecraft:amethyst_shard' && item.nameTag === 'Peer shard'), 'The child table in the peer pack rolled');
  test.succeed();
}).structureName('core:empty').tag('core_loot');

async function mine(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const spot = test.worldLocation({ x: 2, y: 2, z: 2 });
  const standing = { ...spot, x: spot.x + 3 };
  const nearby = { type: 'minecraft:item', location: spot, maxDistance: 3 };
  const existing = new Set(dimension.getEntities(nearby).map(entity => entity.id));
  const newItems = (): Entity[] => dimension.getEntities(nearby).filter(entity => !existing.has(entity.id));

  dimension.getBlock({ ...standing, y: standing.y - 1 })!.setType('minecraft:stone');
  dimension.getBlock({ ...spot, y: spot.y - 1 })!.setType('minecraft:stone');
  const player = spawnSimulatedPlayer({ ...standing, dimension }, 'LootMiner', GameMode.Survival);
  const breaks: string[] = [];
  const listener = world.afterEvents.playerBreakBlock.subscribe((event) => {
    if (event.player.id === player.id && event.brokenBlockPermutation.type.id === ore) {
      breaks.push(event.itemStackBeforeBreak?.typeId ?? 'empty hand');
    }
  });

  try {
    for (const tool of ['minecraft:iron_pickaxe', 'minecraft:wooden_pickaxe']) {
      const round = breaks.length;
      const control = dimension.spawnItem(new ItemStack('minecraft:copper_ingot'), { ...spot, x: spot.x - 1 });

      dimension.getBlock(spot)!.setType(ore);
      player.setItem(new ItemStack(tool), 0, true);
      await system.waitTicks(3);
      test.assert(player.breakBlock(spot), 'The simulated player started mining with ' + tool);

      for (let tick = 0; tick < 70 && breaks.length === round; tick++) { await system.waitTicks(1); }

      test.assert(breaks[round] === tool, 'The player broke the ore with ' + tool);
      await system.waitTicks(5);
      const entities = newItems();
      const drops = entities.filter(entity => entity.id !== control.id).map(entity => entity.getComponent('item')!.itemStack);
      const copper = drops.find(item => item.typeId === 'minecraft:copper_ingot');
      const iron = tool === 'minecraft:iron_pickaxe';

      test.assert(control.isValid && !control.getComponent('item')!.itemStack.nameTag, 'The unrelated copper stayed unchanged');
      test.assert(drops.length === (iron ? 3 : 2), 'Unexpected drops for ' + tool + ': ' + drops.map(item => item.typeId).join(', '));
      test.assert(drops.some(item => item.typeId === 'minecraft:flint'), 'The local native pool rolled');
      test.assert(drops.some(item => item.nameTag === 'Peer shard'), 'The native cross-pack pool rolled');
      test.assert(iron ? copper?.nameTag === 'Mined copper' : !copper, 'The native tool gate selected the scripted entry');

      if (iron) {
        test.assert(copper?.getLore().join('|') === 'minecraft:overworld|dimension', 'Loose item callback context: ' + copper?.getLore().join('|'));
      }

      for (const entity of entities) { entity.remove(); }
    }
  } finally {
    world.afterEvents.playerBreakBlock.unsubscribe(listener);
    player.disconnect();

    for (const item of newItems()) { item.remove(); }
  }
}

register('core_loot', 'owned_block', (test) => {
  void mine(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').maxTicks(260);

async function foreignHandlers(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const spot = test.worldLocation({ x: 2, y: 2, z: 2 });
  const standing = { ...spot, x: spot.x + 3 };

  dimension.getBlock({ ...standing, y: standing.y - 1 })!.setType('minecraft:stone');
  dimension.getBlock({ ...spot, y: spot.y - 1 })!.setType('minecraft:stone');
  const miner = spawnSimulatedPlayer({ ...standing, dimension }, 'GuildMiner', GameMode.Survival);
  const nearby = { type: 'minecraft:item', location: spot, maxDistance: 3 };
  const previous = new Set(dimension.getEntities(nearby).map(entity => entity.id));
  const drops = (): Entity[] => dimension.getEntities(nearby).filter(entity => !previous.has(entity.id));
  const stamped = (item: ItemStack): boolean => item.nameTag === 'Guild issue'
    && item.getLore().join('|') === 'Forged|Stamped by the peer' && item.getComponent('enchantable')?.getEnchantment('sharpness')?.level === 2
    && (item.getComponent('durability')?.damage ?? 0) > 0;

  try {
    dimension.getBlock(spot)!.setType('core_fixture:guild_ore');
    miner.setItem(new ItemStack('minecraft:iron_pickaxe'), 0, true);
    await system.waitTicks(8);
    test.assert(miner.breakBlock(spot), 'The simulated player started mining the guild ore');

    for (let tick = 0; tick < 220 && !drops().some(e => stamped(e.getComponent('item')!.itemStack)); tick++) { await system.waitTicks(1); }

    await system.waitTicks(5);
    const items = drops().map(e => e.getComponent('item')!.itemStack);

    test.assert(items.length === 1 && stamped(items[0]), 'Mining delivered one peer-stamped enchanted, worn sword');
    const result = await getLoot()!.rollAsync('core_fixture:core_fixture/remote_blade', { dimension: dimension.id, tool: new ItemStack('minecraft:iron_pickaxe') });

    test.assert(result.length === 1 && stamped(result[0]), 'The explicit roll preserved the selected stack across the handler request');
    const [book] = await getLoot()!.rollAsync('core_fixture_peer:signed', { dimension: dimension.id, origin: spot });

    test.assert(book.nameTag === 'Peer book' && book.getLore().join() === 'Stamped by the peer', 'The public table delegates its own published callback to its owner');
    const fortuneTool = new ItemStack('minecraft:iron_pickaxe');
    const reward = 'core_fixture:core_fixture/fortune_reward';
    const context = { dimension: dimension.id, origin: spot, tool: fortuneTool };

    test.assert((await getLoot()!.rollAsync(reward, context)).length === 0, 'An unenchanted tool misses the Fortune reward');
    fortuneTool.getComponent('enchantable')!.addEnchantment({ type: new EnchantmentType('fortune'), level: 3 });
    const prizes = await getLoot()!.rollAsync(reward, context);

    test.assert(prizes.length === 2 && prizes[0].amount === 64 && prizes[1].amount === 16
      && prizes.every(item => item.nameTag === 'Fortune reward' && item.getLore().includes('Stamped by the peer')),
    'The time and Fortune predicates selected a capped reward and the peer named all 80 items');
    test.assert(dimension.getEntities({ type: 'core_fixture_peer:__core_loot_transfer_v1', location: spot, maxDistance: 10 }).length === 0, 'Native transfer slots were released');
  } finally {
    miner.disconnect();

    for (const entity of drops()) { entity.remove(); }
  }
}

register('core_loot', 'required_handlers', (test) => {
  void foreignHandlers(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').maxTicks(620);

async function mineGlass(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const spot = test.worldLocation({ x: 2, y: 2, z: 2 });
  const standing = { ...spot, x: spot.x + 3 };

  for (const point of [spot, standing]) { dimension.getBlock({ ...point, y: point.y - 1 })!.setType('minecraft:stone'); }

  const miner = spawnSimulatedPlayer({ ...standing, dimension }, 'GlassCutter', GameMode.Survival);
  const nearby = { type: 'minecraft:item', location: spot, maxDistance: 3 };
  const existing = new Set(dimension.getEntities(nearby).map(entity => entity.id));
  const drops = (): Entity[] => dimension.getEntities(nearby).filter(entity => !existing.has(entity.id));

  try {
    await system.waitTicks(50);
    const tool = new ItemStack('minecraft:iron_pickaxe');

    tool.nameTag = 'Glass cutter';
    tool.getComponent('durability')!.damage = 13;
    miner.setItem(tool, 0, true);
    dimension.getBlock(spot)!.setType('minecraft:glass');
    test.assert(miner.breakBlock(spot), 'Started mining glass');

    for (let tick = 0; tick < 160 && !drops().length; tick++) { await system.waitTicks(1); }

    await system.waitTicks(5);
    const items = drops().map(entity => entity.getComponent('item')!.itemStack);

    test.assert(items.length === 1 && items[0].typeId === 'minecraft:emerald' && items[0].amount === 1
      && items[0].nameTag === 'Guild credit' && items[0].getLore().join() === 'Stamped by the peer', 'The modifier checked the pre-break tool and awarded one peer-stamped emerald');
  } finally {
    miner.disconnect();

    for (const entity of drops()) { entity.remove(); }
  }
}

register('core_loot', 'required_modifier', (test) => {
  void mineGlass(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').maxTicks(300);

async function modifyNativeDeathDrop(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const spot = test.worldLocation({ x: 2, y: 2, z: 2 });
  const nearby = { type: 'minecraft:item', location: spot, maxDistance: 4 };
  const existing = new Set(dimension.getEntities(nearby).map(entity => entity.id));
  const drops = (): Entity[] => dimension.getEntities(nearby).filter(entity => !existing.has(entity.id));
  const saved = world.gameRules.doMobLoot;
  const existingRank = world.scoreboard.getObjective('bc_loot_rank');
  const rank = existingRank ?? world.scoreboard.addObjective('bc_loot_rank');

  try {
    world.gameRules.doMobLoot = true;
    dimension.getBlock({ ...spot, y: spot.y - 1 })!.setType('minecraft:stone');
    await system.waitTicks(85);
    const pig = dimension.spawnEntity('minecraft:pig', { x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 }, { spawnEvent: 'minecraft:spawn_adult' });

    pig.nameTag = 'Prize hog';
    rank.setScore(pig, 7);
    test.assert(pig.kill(), 'Killed the pig with its vanilla loot table');
    await system.waitTicks(25);
    const items = drops().map(entity => entity.getComponent('item')!.itemStack);

    test.assert(items.length === 1 && items[0].typeId === 'minecraft:lapis_lazuli' && items[0].amount >= 1 && items[0].amount <= 3,
      'Replaced the actual native pork stack with one stack of the same amount');
    test.assert(items[0].nameTag === 'Prize hog', 'The scored mob supplied its name to the native drop');
  } finally {
    world.gameRules.doMobLoot = saved;

    if (!existingRank) { world.scoreboard.removeObjective(rank); }

    for (const entity of drops()) { entity.remove(); }
  }
}

register('core_loot', 'native_death_drop', (test) => {
  void modifyNativeDeathDrop(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').maxTicks(220);

async function playerKillTool(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const base = test.worldLocation({ x: 2, y: 14, z: 2 });
  const position = (x: number, z = 0): Vector3 => ({ x: base.x + x + 0.5, y: base.y, z: base.z + z + 0.5 });
  const floor = new Map<Block, BlockPermutation>();

  for (let x = -1; x <= 8; x++) {
    for (let z = -1; z <= 1; z++) {
      const block = dimension.getBlock({ ...position(x, z), y: base.y - 1 })!;

      floor.set(block, block.permutation);
      block.setType('minecraft:stone');
    }
  }

  const area = { type: 'minecraft:item', location: position(4), maxDistance: 6 };
  const existing = new Set(dimension.getEntities(area).map(entity => entity.id));
  const drops = (): Entity[] => dimension.getEntities(area).filter(entity => !existing.has(entity.id));
  const player = spawnSimulatedPlayer({ ...position(0), dimension }, 'LootHunter', GameMode.Survival);
  let target: Entity | undefined;
  let wolf: Entity | undefined;
  const mobLoot = world.gameRules.doMobLoot;
  let swapOnDrop = false;
  const listener = world.afterEvents.entityItemDrop.subscribe(({ entity }) => {
    if (swapOnDrop && entity.id === target?.id) {
      player.setItem(new ItemStack('minecraft:stick'), 2, true);
      swapOnDrop = false;
    }
  });

  try {
    await system.waitTicks(85);

    for (const [mode, flintName] of [
      ['melee', 'Trophy blade'], ['bare', 'Player kill'], ['broken', 'Player kill'],
      ['bow', 'Held item'], ['bow_swap', 'Trophy blade'], ['environment', undefined],
      ['wild', undefined], ['pet', undefined], ['disabled', undefined],
    ] as const) {
      world.gameRules.doMobLoot = mode !== 'disabled';
      const ranged = mode === 'bow' || mode === 'bow_swap';
      const spot = position(ranged ? 7 : 2);
      const sword = new ItemStack('minecraft:iron_sword');
      const durability = sword.getComponent('durability')!;

      sword.nameTag = 'Trophy blade';
      sword.getComponent('enchantable')!.addEnchantment({ type: new EnchantmentType('looting'), level: 2 });
      durability.damage = mode === 'broken' ? durability.maxDurability : mode === 'melee' ? 12 : 13;
      swapOnDrop = mode === 'melee';
      player.teleport(position(0));
      player.setItem(sword, 0, true);
      target = dimension.spawnEntity('core_fixture:weapon_target', spot);
      await system.waitTicks(4);

      if (ranged) {
        player.setItem(new ItemStack('minecraft:bow'), 0, true);
        player.setItem(new ItemStack('minecraft:arrow', 4), 1);
        player.lookAtLocation({ ...spot, y: spot.y + 0.9 });
        await system.waitTicks(6);
        test.assert(player.useItemInSlot(0), 'Drew the bow for ' + mode);
        await system.waitTicks(26);
        player.stopUsingItem();

        if (mode === 'bow_swap') { player.setItem(sword, 2, true); }
      } else if (mode === 'pet' || mode === 'wild') {
        wolf = dimension.spawnEntity('minecraft:wolf', position(5));

        if (mode === 'pet') {
          test.assert(wolf.getComponent('tameable')!.tame(player), 'Tamed the attacking wolf');
          await system.waitTicks(2);
        }

        test.assert(target.applyDamage(5, { cause: EntityDamageCause.entityAttack, damagingEntity: wolf }), 'Applied wolf damage');
      } else if (mode === 'environment') {
        test.assert(target.kill(), 'Killed the target without crediting the armed player');
      } else {
        if (mode === 'bare') { player.selectedSlotIndex = 8; }

        player.lookAtEntity(target);
        await system.waitTicks(2);
        test.assert(player.attackEntity(target), 'Attacked the target for ' + mode);
      }

      // Move outside pickup range while keeping the selected item for the death roll.
      player.teleport(position(-1));
      let items: ItemStack[] = [];

      for (let tick = 0; tick < (mode === 'disabled' ? 30 : 100); tick++) {
        await system.waitTicks(1);
        items = drops().map(entity => entity.getComponent('item')!.itemStack);

        if (items.some(item => item.typeId === 'minecraft:flint' && item.nameTag === flintName)) { break; }
      }

      await system.waitTicks(10);
      items = drops().map(entity => entity.getComponent('item')!.itemStack);
      const count = (id: string): number => items.reduce((total, item) => total + (item.typeId === 'minecraft:' + id ? item.amount : 0), 0);
      const credited = flintName !== undefined || mode === 'pet';
      const blade = flintName === 'Trophy blade';
      const details = mode + ' dropped ' + items.map(item => item.typeId + '/' + (item.nameTag ?? '')).join(', ');

      test.assert(!swapOnDrop, 'Switched items on native delivery while the death modifier still used the captured blade');
      const flint = items.find(item => item.typeId === 'minecraft:flint');

      test.assert(mode === 'disabled' ? items.length === 0 : count('flint') === 1 && flint?.nameTag === flintName, details);
      test.assert((flint?.getLore()[0] === 'Peer hunt') === (flintName !== undefined), 'Peer ran before the player modifier: ' + details);
      test.assert(count('emerald') === Number(blade) && count('diamond') === Number(blade), 'Native and Core sword checks: ' + details);
      test.assert(count('lapis_lazuli') === Number(mode === 'bow') && count('copper_ingot') === Number(mode === 'bow'), 'Native and Core bow checks: ' + details);
      test.assert(count('gold_nugget') === Number(credited) && count('iron_nugget') === Number(credited), 'Native and peer pet credit: ' + details);
      test.assert(count('coal') === Number(blade) && count('charcoal') === Number(blade), 'Native and peer Looting II: ' + details);

      for (const entity of drops()) { entity.remove(); }

      if (target.isValid) { target.remove(); }

      if (wolf?.isValid) { wolf.remove(); }

      await system.waitTicks(15);
    }
  } finally {
    world.afterEvents.entityItemDrop.unsubscribe(listener);
    world.gameRules.doMobLoot = mobLoot;

    if (wolf?.isValid) { wolf.remove(); }

    if (target?.isValid) { target.remove(); }

    player.disconnect();

    for (const entity of drops()) { entity.remove(); }

    for (const [block, permutation] of floor) { block.setPermutation(permutation); }
  }
}

register('core_loot', 'player_kill_tool', (test) => {
  void playerKillTool(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').batch('player_kill_tool').maxTicks(850);

async function subjectBonuses(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const spot = test.worldLocation({ x: 2, y: 2, z: 2 });
  const floor = { ...spot, y: spot.y - 1 };
  const standing = { ...spot, x: spot.x + 2, z: spot.z + 1 };
  const manager = world.getLootTableManager();
  const nearby = { type: 'minecraft:item', location: spot, maxDistance: 4 };
  const existing = new Set(dimension.getEntities(nearby).map(entity => entity.id));
  const drops = (): Entity[] => dimension.getEntities(nearby).filter(entity => !existing.has(entity.id));
  let chest: ItemStack | undefined;
  let egg: ItemStack | undefined;

  dimension.getBlock(floor)!.setType('minecraft:stone');
  dimension.getBlock({ ...standing, y: standing.y - 1 })!.setType('minecraft:stone');
  await system.waitTicks(85);

  try {
    for (const age of ['adult', 'baby', 'grown']) {
      const subject = dimension.spawnEntity('core_fixture:loot_subject', spot);

      if (age !== 'adult') { subject.triggerEvent('core_fixture:born'); await system.waitTicks(2); }

      if (age === 'grown') { subject.triggerEvent('core_fixture:grown'); await system.waitTicks(2); }

      const native = manager.generateLootFromEntity(subject) ?? [];
      const isBaby = native.some(item => item.typeId === 'minecraft:feather');

      test.assert(isBaby === (age === 'baby'), 'Native is_baby on ' + age);
      test.assert(subject.kill(), 'Killed the ' + age + ' loot subject');
      await system.waitTicks(24);
      const items = drops().map(entity => entity.getComponent('item')!.itemStack);
      const bonuses = items.filter(item => item.getLore()[0] === 'Bonus');

      test.assert(items.some(item => item.nameTag === 'Death recorded'), 'The death modifier ran on ' + age);
      test.assert(bonuses.length === (isBaby ? 2 : 0), 'Bonus pool and entry matched native is_baby on ' + age);

      for (const item of bonuses) {
        item.setLore([]);
        const reference = native.find(stack => stack.typeId === item.typeId);

        test.assert(reference !== undefined && reference.isStackableWith(item), 'The native and bonus stacks agree for ' + item.typeId);

        if (item.typeId === 'minecraft:chest') { chest = item; }

        if (item.typeId === 'minecraft:sheep_spawn_egg') { egg = item; }
      }

      for (const entity of drops()) { entity.remove(); }
    }

    if (!chest || !egg) { throw new Error('Missing baby loot chest or sheep egg'); }

    test.assert(!chest.nameTag && egg.nameTag === 'Flock', 'Native difficulty conditions gated the individual name functions');
    const player = spawnSimulatedPlayer({ ...standing, dimension }, 'LootKeeper', GameMode.Survival);

    try {
      player.setItem(chest, 0, true);
      player.lookAtBlock(floor);
      await system.waitTicks(12);
      test.assert(player.useItemInSlotOnBlock(0, floor, Direction.Up), 'Placed the bonus chest');
      await system.waitTicks(5);
      const placed = dimension.getBlock(spot)!;

      player.interactWithBlock(spot);
      await system.waitTicks(3);
      const inventory = placed.getComponent('inventory')?.container;

      if (!inventory) { throw new Error('The placed bonus chest has no inventory at ' + JSON.stringify(spot)); }

      const contents = Array.from({ length: inventory.size }, (_, slot) => inventory.getItem(slot)).filter(item => item !== undefined);

      test.assert(contents.length === 2 && contents.some(item => item.typeId === 'minecraft:flint')
        && contents.some(item => item.nameTag === 'Peer shard'), 'The opened bonus chest rolled its local and peer loot');
      placed.setType('minecraft:air');
      const sheep = { type: 'minecraft:sheep', location: spot, maxDistance: 4 };
      const previous = new Set(dimension.getEntities(sheep).map(entity => entity.id));

      player.setItem(egg, 0, true);
      await system.waitTicks(12);
      test.assert(player.useItemInSlotOnBlock(0, floor, Direction.Up), 'Used the bonus egg');
      await system.waitTicks(5);
      const hatched = dimension.getEntities(sheep).filter(entity => !previous.has(entity.id));

      test.assert(hatched.length === 1, 'The bonus egg hatched a sheep');

      for (const entity of hatched) { entity.remove(); }
    } finally { player.disconnect(); }
  } finally {
    for (const entity of drops()) { entity.remove(); }
  }
}

register('core_loot', 'subject_bonuses', (test) => {
  void subjectBonuses(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').maxTicks(350);

async function livingSubject(test: Test): Promise<void> {
  const dimension = test.getDimension();
  const spot = test.worldLocation({ x: 2, y: 2, z: 2 });
  const standing = { ...spot, z: spot.z + 2 };
  const mob = 'core_fixture:loot_subject';
  const early = dimension.spawnEntity(mob, spot, { spawnEvent: 'core_fixture:born' });

  await system.waitTicks(2);
  early.triggerEvent('core_fixture:grown');
  await system.waitTicks(85);
  const baby = dimension.spawnEntity(mob, spot, { spawnEvent: 'core_fixture:born' });
  const adult = dimension.spawnEntity(mob, { ...spot, x: spot.x + 1 });
  const subjects = [early, baby, adult];
  // eslint-disable-next-line @minecraft/avoid-unnecessary-command -- EntityQueryOptions cannot match a mob's main-hand item.
  const hasGear = (entity: Entity): boolean => entity.runCommand('testfor @s[hasitem={item=amethyst_shard,location=slot.weapon.mainhand}]').successCount === 1;
  const gifts: Entity[] = [];
  const drops: string[] = [];
  const dropListener = world.afterEvents.entityItemDrop.subscribe(({ entity }) => { drops.push(entity.id); });
  const spawnListener = world.afterEvents.entitySpawn.subscribe(({ entity }) => {
    if (entity.typeId === 'minecraft:item' && entity.getComponent('item')?.itemStack.nameTag === 'Baby gift') { gifts.push(entity); }
  });

  dimension.getBlock({ ...standing, y: standing.y - 1 })!.setType('minecraft:stone');
  const player = spawnSimulatedPlayer({ ...standing, dimension }, 'LootVisitor', GameMode.Survival);

  try {
    await system.waitTicks(4);
    test.assert(hasGear(early) && hasGear(baby) && !hasGear(adult), 'Mob gear used the age at spawn, including the mob that already grew up');

    for (const subject of [adult, baby]) {
      test.assert(player.interactWithEntity(subject), 'Interacted with the live mob');
      await system.waitTicks(6);
      test.assert(drops.includes(subject.id), 'The living mob emitted an item-drop event');
      test.assert(gifts.length === (subject === baby ? 1 : 0), 'The baby alone received the live-drop bonus');
    }
  } finally {
    world.afterEvents.entityItemDrop.unsubscribe(dropListener);
    world.afterEvents.entitySpawn.unsubscribe(spawnListener);
    player.disconnect();

    for (const entity of [...subjects, ...gifts]) { if (entity.isValid) { entity.remove(); } }
  }
}

register('core_loot', 'living_subject', (test) => {
  void livingSubject(test).then(() => { test.succeed(); }, (error: unknown) => { test.fail(String(error)); });
}).structureName('core:empty').tag('core_loot').maxTicks(220);
