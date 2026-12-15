import type { BlockPermutation, ItemStack } from '@minecraft/server';

export const native = {
  async item(item: ItemStack): Promise<ItemStack> {
    return item.clone();
  },
  async permutation(value: BlockPermutation): Promise<BlockPermutation> {
    return value;
  },
};
