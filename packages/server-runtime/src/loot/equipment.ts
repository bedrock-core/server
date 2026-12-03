import type { Entity } from '@minecraft/server';
import { equipmentSlot, lootId, type LootRecord } from './data';

/** Resolve gear tables across the installed publications before Bedrock writes a stack into a mob slot. */
export function equipmentRules(tables: ReadonlyMap<string, LootRecord>) {
  const byPath = new Map<string, LootRecord[]>();
  const verified = new Set<string>();

  function checkPath(path: string, visiting: Set<string>): void {
    if (verified.has(path)) { return; }

    if (visiting.has(path)) { throw new TypeError(`cyclic equipment table '${path}'`); }

    visiting.add(path);

    for (const table of byPath.get(path) ?? []) {
      if (Array.isArray(table.steps) && table.steps.length) {
        throw new TypeError(`equipment table '${table.id}' requires script item delivery. Use native item functions for equipped stacks`);
      }

      if (Array.isArray(table.includes)) {
        for (const child of table.includes) { if (typeof child === 'string') { checkPath(child, visiting); } }
      }
    }

    visiting.delete(path);
    verified.add(path);
  }

  return (target: LootRecord, tableId: unknown): ((entity: Entity) => void) => {
    const slot = equipmentSlot(target.slot);
    const match = target.item;

    if (!slot || (match !== undefined && !lootId(match))) { throw new TypeError('invalid equipment slot or item match'); }

    if (target.entity === 'minecraft:player') { throw new TypeError('entity_equipment targets mobs'); }

    if (!lootId(tableId)) { throw new TypeError('entity_equipment requires a named native gear table'); }

    const path = tables.get(tableId)?.path;

    if (typeof path !== 'string') { throw new TypeError(`missing native equipment table '${tableId}'`); }

    if (!/^[a-zA-Z0-9_. /-]+$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new TypeError(`invalid native equipment table path '${path}'`);
    }

    if (byPath.size === 0) {
      for (const table of tables.values()) {
        if (typeof table.path !== 'string') { continue; }

        const at = byPath.get(table.path) ?? [];

        at.push(table);
        byPath.set(table.path, at);
      }
    }

    checkPath(path, new Set());
    const selector = match ? `@s[hasitem={location=${slot},item=${match}}]` : '@s';
    const equip = `loot replace entity ${selector} ${slot} 0 1 loot "${path}"`;

    return (entity) => {
      // Vanilla mobs do not expose equippable. Keeping air succeeds only in an empty slot.
      if (!match && !entity.runCommand(`replaceitem entity @s ${slot} 0 keep minecraft:air`).successCount) { return; }

      entity.runCommand(equip);
    };
  };
}
