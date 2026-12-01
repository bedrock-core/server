import { BookError, BookPageContentError, ContainerRulesError, ItemStack, Potions, type RawMessage } from '@minecraft/server';

/** Reconstruct the original string or RawMessage input for each lore line. */
export function readLore(item: ItemStack): (string | RawMessage)[] {
  const strings = item.getLore();

  if (!strings.length) { return []; }

  return item.getRawLore().map((line, index) => line.text === strings[index] && Object.keys(line).length === 1 ? strings[index] : line);
}

function withPotionEffect(source: ItemStack, defaults: ItemStack, target: ItemStack): ItemStack {
  const potion = source.getComponent('potion');
  const delivery = target.getComponent('potion');

  if (!potion || !delivery) { return target; }

  try {
    const effect = potion.potionEffectType;

    if (effect.id === defaults.getComponent('potion')?.potionEffectType.id) { return target; }

    const replacement = Potions.resolve(effect, delivery.potionDeliveryType);

    return replacement.typeId === target.typeId ? replacement : target;
  } catch {
    // Bedrock exposes only registered effect and delivery combinations.
    return target;
  }
}

function withInventory(source: ItemStack, target: ItemStack): ItemStack {
  const inventory = source.getComponent('inventory')?.container;

  if (!inventory || inventory.emptySlotsCount === inventory.size || !target.hasComponent('inventory')) { return target; }

  // Stage the entire inventory so a rejected slot cannot produce a half-filled replacement.
  const candidate = target.clone();
  const output = candidate.getComponent('inventory')!.container;

  try {
    output.clearAll();

    for (let slot = 0; slot < inventory.size; slot++) {
      const item = inventory.getItem(slot);

      if (!item) { continue; }

      if (slot >= output.size) { return target; }

      output.setItem(slot, item);

      if (output.getItem(slot)?.amount !== item.amount) { return target; }
    }
  } catch (error) {
    if (error instanceof ContainerRulesError) { return target; }

    throw error;
  }

  return candidate;
}

function withBookPages(source: ItemStack, target: ItemStack): ItemStack {
  const book = source.getComponent('book');

  if (!book?.pageCount || !target.hasComponent('book')) { return target; }

  const candidate = target.clone();
  const raw = book.rawContents;

  try {
    candidate.getComponent('book')!.setContents(book.contents.map((text, index) => text ?? raw[index] ?? ''));
  } catch (error) {
    if (error instanceof BookError || error instanceof BookPageContentError) { return target; }

    throw error;
  }

  return candidate;
}

/** Reapply observable stack overrides to the new type's defaults. The loot chain owns the total count. */
export function replaceLootItem(source: ItemStack, id: string): ItemStack {
  const defaults = new ItemStack(source.typeId);
  let target = new ItemStack(id);

  if (source.isStackableWith(defaults)) { return target; }

  target = withPotionEffect(source, defaults, target);
  target = withInventory(source, target);
  target = withBookPages(source, target);

  if (source.nameTag !== defaults.nameTag) { target.nameTag = source.nameTag; }

  if (source.keepOnDeath !== defaults.keepOnDeath) { target.keepOnDeath = source.keepOnDeath; }

  if (source.lockMode !== defaults.lockMode) { target.lockMode = source.lockMode; }

  const lore = readLore(source);
  const destroy = source.getCanDestroy();
  const place = source.getCanPlaceOn();

  if (JSON.stringify(lore) !== JSON.stringify(readLore(defaults))) { target.setLore(lore); }

  if (JSON.stringify(destroy) !== JSON.stringify(defaults.getCanDestroy())) { target.setCanDestroy(destroy); }

  if (JSON.stringify(place) !== JSON.stringify(defaults.getCanPlaceOn())) { target.setCanPlaceOn(place); }

  if (target.maxAmount === 1) {
    for (const key of source.getDynamicPropertyIds()) { target.setDynamicProperty(key, source.getDynamicProperty(key)); }
  }

  const wear = source.getComponent('durability');
  const targetWear = target.getComponent('durability');

  if (wear && targetWear) {
    const initial = defaults.getComponent('durability');

    if (wear.damage !== initial?.damage) { targetWear.damage = Math.min(wear.damage, targetWear.maxDurability); }

    if (wear.unbreakable !== initial?.unbreakable) { targetWear.unbreakable = wear.unbreakable; }
  }

  const enchantable = source.getComponent('enchantable');
  const targetEnchants = target.getComponent('enchantable');

  if (enchantable && targetEnchants) {
    const initial = defaults.getComponent('enchantable');

    for (const enchant of enchantable.getEnchantments()) {
      if (initial?.getEnchantment(enchant.type)?.level === enchant.level || enchant.level < 1 || enchant.level > enchant.type.maxLevel) { continue; }

      if (targetEnchants.canAddEnchantment(enchant)) { targetEnchants.addEnchantment(enchant); }
    }
  }

  const dye = source.getComponent('dyeable');
  const targetDye = target.getComponent('dyeable');

  if (dye && targetDye) {
    const color = dye.color;
    const initial = defaults.getComponent('dyeable')?.color;

    if (color?.red !== initial?.red || color?.green !== initial?.green || color?.blue !== initial?.blue) { targetDye.color = color; }
  }

  return target;
}
