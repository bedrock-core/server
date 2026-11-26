import { GameMode, ItemStack, system, world, type Entity } from '@minecraft/server';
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
