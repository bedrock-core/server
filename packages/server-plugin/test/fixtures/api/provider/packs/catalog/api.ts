export const catalog = {
  async hasStock(item: string): Promise<boolean> {
    return item === 'minecraft:emerald';
  },
};
