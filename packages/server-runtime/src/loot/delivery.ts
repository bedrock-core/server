import { system, world, type Entity, type ItemStack } from '@minecraft/server';
import { lootMark, recoverLootItem } from './compile';
import type { LootContext } from './data';
import { at, type Result } from './evaluation';

export function substitute(item: Entity, result: ItemStack[]): void {
  const replacements: Entity[] = [];

  try {
    for (const stack of result) { replacements.push(item.dimension.spawnItem(stack, item.location)); }

    item.remove();
  } catch (error) {
    for (const replacement of replacements) { if (replacement.isValid) { replacement.remove(); } }

    throw error;
  }
}

type Report = (id: string, error: unknown) => void;

/** Claim a drop before a remote request can yield to pickup or a second delivery event. */
export function deliverGround(entity: Entity, original: ItemStack, key: string | undefined,
  evaluate: () => Result<ItemStack[] | undefined>, report: Report): void {
  const recover = (error: unknown): ItemStack[] => {
    report(key ?? original.typeId, error);

    return key ? recoverLootItem(original, key) : [original];
  };

  let result: Result<ItemStack[] | undefined>;

  try { result = evaluate(); } catch (error) { result = recover(error); }

  if (!(result instanceof Promise)) {
    if (result) { substitute(entity, result); }

    return;
  }

  const dimension = entity.dimension;
  const location = entity.location;

  entity.remove();
  void result.catch(recover).then((stacks) => {
    for (const stack of stacks ?? [original]) { dimension.spawnItem(stack, location); }
  }).catch((error) => { report(key ?? original.typeId, error); });
}

interface Delivery {
  owner: string;
  hasSteps(): boolean;
  finish(item: ItemStack, key: string, context: LootContext): Result<ItemStack[]>;
  report(id: string, error: unknown): void;
}

/** Apply only items identified by this pack's native table. Clear provenance on first delivery. */
export function observeLoot(delivery: Delivery): () => void {
  let observing = true;

  function own(item: ItemStack): string | undefined {
    const key = lootMark(item);

    return key?.startsWith(delivery.owner + ':') ? key : undefined;
  }

  const signals = world.afterEvents;
  const changed = signals.playerInventoryItemChange?.subscribe(({ player, slot, itemStack, inventoryType }) => {
    if (!delivery.hasSteps() || !player?.isValid || (inventoryType !== 'Inventory' && inventoryType !== 'Hotbar') || !itemStack || !own(itemStack)) { return; }

    const container = player.getComponent('inventory')?.container;
    const item = container?.getItem(slot);
    const key = item && own(item);

    if (!container || !item || !key) { return; }

    const dimension = player.dimension;
    const location = player.location;

    const recover = (error: unknown): ItemStack[] => {
      delivery.report(key, error);

      return recoverLootItem(item, key);
    };

    let result: Result<ItemStack[]>;

    try { result = delivery.finish(item, key, at({ dimension: dimension.id }, dimension, location)); } catch (error) { result = recover(error); }

    if (result instanceof Promise) {
      container.setItem(slot, undefined);
      void result.catch(recover).then((stacks) => {
        const inventory = player.isValid ? player.getComponent('inventory')?.container : undefined;

        for (const stack of stacks) {
          if (inventory && !inventory.getItem(slot)) { inventory.setItem(slot, stack); continue; }

          const remainder = inventory ? inventory.addItem(stack) : stack;

          if (remainder) { dimension.spawnItem(remainder, location); }
        }
      }).catch((error) => { delivery.report(key, error); });

      return;
    }

    const [first, ...extra] = result;
    const originals = extra.length ? Array.from({ length: container.size }, (_, i) => container.getItem(i)) : [];
    const spawned: Entity[] = [];

    try {
      container.setItem(slot, first);

      for (const stack of extra) {
        const remainder = container.addItem(stack);

        if (remainder) { spawned.push(player.dimension.spawnItem(remainder, player.location)); }
      }
    } catch (error) {
      for (const entity of spawned) { if (entity.isValid) { entity.remove(); } }

      for (const [i, original] of originals.entries()) { container.setItem(i, original); }

      delivery.report(key, error);
    }
  });

  // Natural entity drops receive their death context first. Loose items from other sources use their own location.
  const spawn = signals.entitySpawn?.subscribe(({ entity }) => {
    if (!delivery.hasSteps() || !entity?.isValid || entity.typeId !== 'minecraft:item') { return; }

    const item = entity.getComponent('item')?.itemStack;

    if (!item || !own(item)) { return; }

    system.run(() => {
      if (!observing || !entity.isValid) { return; }

      const stack = entity.getComponent('item')?.itemStack;
      const key = stack && own(stack);

      if (!key || !stack) { return; }

      const context = at({ dimension: entity.dimension.id }, entity.dimension, entity.location);

      deliverGround(entity, stack, key, () => delivery.finish(stack, key, context), delivery.report);
    });
  });

  return () => {
    observing = false;

    if (changed) { signals.playerInventoryItemChange.unsubscribe(changed); }

    if (spawn) { signals.entitySpawn.unsubscribe(spawn); }
  };
}
