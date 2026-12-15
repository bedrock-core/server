import { BlockPermutation, ItemLockMode, ItemStack } from '@minecraft/server';
import type { Test } from '@minecraft/server-gametest';
import { native } from '@bedrock-core/api-provider';

/** Native values are reconstructed from the API contract in the receiving pack. */
export async function nativeContracts(test: Test): Promise<void> {
  const item = new ItemStack('minecraft:stone', 7);
  const copied = await native.item(item);

  test.assert(copied instanceof ItemStack && copied !== item && copied.amount === item.amount && copied.isStackableWith(item), 'ItemStack snapshots preserve native stacking data and amount');
  copied.amount = 2;
  test.assert(item.amount === 7, 'ItemStack snapshots are independent receiving values');
  let rejected = false;

  try {
    await native.item(new ItemStack('minecraft:diamond_sword'));
  } catch (error) {
    rejected = String(error).includes('fidelity');
  }

  test.assert(rejected, 'Items without a fidelity check reject instead of losing data');
  const decorated = new ItemStack('minecraft:stone', 3);

  decorated.nameTag = 'Copied metadata';
  decorated.keepOnDeath = true;
  decorated.lockMode = ItemLockMode.slot;
  decorated.setLore([{ text: 'Exact lore' }, { translate: 'item.apple.name' }]);
  decorated.setCanDestroy(['minecraft:dirt']);
  decorated.setCanPlaceOn(['minecraft:stone']);
  const equivalent = decorated.isStackableWith(decorated.clone());

  if (equivalent) {
    const snapshot = await native.item(decorated);

    test.assert(snapshot.isStackableWith(decorated) && snapshot.amount === 3
      && JSON.stringify(snapshot.getRawLore()) === JSON.stringify(decorated.getRawLore()), 'Supported custom item metadata and raw lore survive a cross-addon copy');
  } else {
    let refused = false;

    try {
      await native.item(decorated);
    } catch {
      refused = true;
    }

    test.assert(refused, 'Non-stackable custom metadata rejects rather than losing data');
  }

  const permutation = BlockPermutation.resolve('minecraft:oak_log', { pillar_axis: 'x' });
  const received = await native.permutation(permutation);

  test.assert(received instanceof BlockPermutation && received.type.id === permutation.type.id
    && JSON.stringify(received.getAllStates()) === JSON.stringify(permutation.getAllStates()), 'BlockPermutation preserves every native block state');
}
