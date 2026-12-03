import { Runtime } from '@bedrock-core/server-runtime';
import { registerLoot } from '@bedrock-core/server-runtime/loot';
import { EnchantmentType, ItemLockMode, ItemStack, Potions } from '@minecraft/server';
import { register } from '@minecraft/server-gametest';
import { testManifest } from './manifest';

declare module '@bedrock-core/server-runtime/loot' {
  interface LootFunctionRegistry { 'loot_migration:source': Record<never, never> }
}

register('core_loot', 'item_replacement', (test) => {
  const runtime = new Runtime();

  try {
    const targets = ['minecraft:diamond_pickaxe', 'minecraft:wooden_pickaxe', 'minecraft:iron_helmet', 'minecraft:apple',
      'minecraft:writable_book', 'minecraft:splash_potion', 'minecraft:red_bundle', 'core_fixture:tint_target'];
    const manifest = { ...testManifest('loot_migration', 'Loot item migration'), dependencies: [] };
    const { loot } = runtime.register({ manifest, loot: registerLoot({
      local: { tables: targets.map(item => ({
        id: 'loot_migration:' + item.split(':')[1], pools: [{ entries: [{ type: 'item', name: 'minecraft:stick',
          functions: [{ function: 'loot_migration:source' }, { function: 'core:set_item', item }] }] }],
      })) },
      functions: { 'loot_migration:source': (_node, _item, context) => context.tool?.clone() },
    }) });
    const roll = (target: string, source: ItemStack): ItemStack[] => loot.roll('loot_migration:' + target, { tool: source });
    const pick = new ItemStack('minecraft:iron_pickaxe');

    pick.nameTag = 'Guild pick';
    pick.setLore([{ translate: 'item.apple.name' }, 'Issued']);
    pick.keepOnDeath = true;
    pick.lockMode = ItemLockMode.inventory;
    pick.setCanDestroy(['minecraft:stone']);
    pick.setCanPlaceOn(['minecraft:dirt']);
    pick.setDynamicProperty('guild_id', 'explorers');
    pick.getComponent('durability')!.damage = 17;
    pick.getComponent('durability')!.unbreakable = true;
    pick.getComponent('enchantable')!.addEnchantment({ type: new EnchantmentType('efficiency'), level: 3 });
    const [diamond] = roll('diamond_pickaxe', pick);

    test.assert(diamond.typeId === 'minecraft:diamond_pickaxe' && diamond.getComponent('durability')!.damage === 17
      && diamond.getComponent('durability')!.unbreakable && diamond.getComponent('durability')!.maxDurability > pick.getComponent('durability')!.maxDurability,
    'The upgrade carried absolute wear and the unbreakable flag onto the new material');
    test.assert(diamond.getComponent('enchantable')?.getEnchantment('efficiency')?.level === 3
      && diamond.getDynamicProperty('guild_id') === 'explorers', 'The upgrade retained a compatible enchantment and a pack-visible property');
    const [apple] = roll('apple', pick);
    const [helmet] = roll('iron_helmet', pick);

    test.assert(!helmet.getComponent('enchantable')!.hasEnchantment('efficiency') && helmet.nameTag === 'Guild pick', 'Incompatible enchantments were skipped individually');
    test.assert(apple.nameTag === pick.nameTag && apple.keepOnDeath && apple.lockMode === pick.lockMode
      && apple.getLore().join() === pick.getLore().join() && JSON.stringify(apple.getRawLore()) === JSON.stringify(pick.getRawLore())
      && apple.getCanDestroy().join() === pick.getCanDestroy().join() && apple.getCanPlaceOn().join() === pick.getCanPlaceOn().join(),
    'A non-tool retained the name, raw lore, flags and both Adventure mode block lists');
    pick.getComponent('durability')!.damage = 150;
    const [wood] = roll('wooden_pickaxe', pick);

    test.assert(wood.getComponent('durability')!.damage === wood.getComponent('durability')!.maxDurability, 'Wear was capped at the destination maximum');
    const reward = new ItemStack('minecraft:emerald', 3);

    reward.nameTag = 'Prize';
    const prizes = roll('diamond_pickaxe', reward);

    test.assert(prizes.length === 3 && prizes.every(item => item.amount === 1 && item.nameTag === 'Prize'), 'Each single-item stack retained the shared metadata');
    const journal = new ItemStack('minecraft:writable_book');
    const pages = journal.getComponent('book')!;

    pages.setContents(['First', { translate: 'item.apple.name' }, '']);
    pages.signBook('Journal', 'Archivist');
    const [draft] = roll('writable_book', journal);

    test.assert(!draft.getComponent('book')!.isSigned && draft.getComponent('book')!.getPageContent(0) === 'First'
      && draft.getComponent('book')!.getRawPageContent(1)?.translate === 'item.apple.name' && draft.getComponent('book')!.pageCount === 3,
    'A writable copy retained the signed book pages, including the translated and blank pages');
    const healing = Potions.resolve('minecraft:healing', 'Consume');
    const [splash] = roll('splash_potion', healing);

    test.assert(splash.typeId === 'minecraft:splash_potion' && splash.getComponent('potion')?.potionEffectType.id === 'minecraft:healing', 'The new delivery type carries the original potion effect');
    const bundle = new ItemStack('minecraft:bundle');

    bundle.getComponent('inventory')!.container.addItem(reward);
    const [red] = roll('red_bundle', bundle);
    const contents = red.getComponent('inventory')!.container.getItem(0);

    test.assert(contents?.amount === 3 && contents.nameTag === 'Prize' && bundle.getComponent('inventory')!.container.getItem(0)?.amount === 3,
      'The new bundle received intact nested items and the source bundle stayed intact');
    const swatch = new ItemStack('core_fixture:tint_source');

    swatch.getComponent('dyeable')!.color = { red: 0.2, green: 0.3, blue: 0.6 };
    const [dyed] = roll('tint_target', swatch);

    test.assert(dyed.getComponent('dyeable')?.color?.blue === swatch.getComponent('dyeable')!.color!.blue, 'Two dyeable item types retained the applied color');
  } finally { runtime.stop(); }

  test.succeed();
}).structureName('core:empty').tag('core_loot').batch('item_replacement');
