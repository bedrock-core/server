import { isRecord } from '#guards';
import support from './support.json' with { type: 'json' };

export const lootMarker = '§0@bedrock-core/loot/';
export const lootTransferName = '__core_loot_transfer_v1';
export const lootTransferSlots = { item: 0, tool: 1, size: 2 } as const;
export const lootModifierTargets = {
  entity_death: 'entity',
  entity_drop: 'entity',
  block_break: 'block',
  entity_equipment: 'entity',
} as const satisfies Record<import('./data').LootModifier['target']['source'], 'block' | 'entity'>;
export const lootSupport = support;

export const lootKinds = ['modifiers', 'predicates', 'item_modifiers', 'tables'] as const;
export type LootKind = typeof lootKinds[number];
export type LootRecord = Record<string, unknown>;
export type PublishedLoot = Partial<Record<LootKind, (LootRecord & { id: string })[]>>;
export interface NativeLootStep {
  key: string;
  gate?: string;
  entryConditions?: LootRecord[];
  conditions?: LootRecord[];
  functions?: LootRecord[];
  pools?: LootRecord[];
}

export type NativeLootPlan = LootRecord & {
  id: string;
  path: string;
  steps: NativeLootStep[];
  includes?: string[];
  toolPath?: string;
  toolError?: string;
  contextual?: true;
};

export const lootId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value);

/** Resolve a canonical behavior-pack loot table path to its registry key. */
export function nativeLootTablePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^loot_tables\/[\w./-]+\.json$/.test(value)) { return undefined; }

  const path = value.slice('loot_tables/'.length, -'.json'.length);

  return path.split('/').every(part => part && part !== '.' && part !== '..') ? path : undefined;
}

/** Visit executable loot nodes without interpreting an addon's handler payload as nested loot. */
export function someLootNode(value: unknown, test: (node: LootRecord) => boolean): boolean {
  if (Array.isArray(value)) { return value.some(child => someLootNode(child, test)); }

  if (!isRecord(value)) { return false; }

  if (test(value)) { return true; }

  if (value.condition !== undefined) {
    if (value.condition === 'core:not') { return someLootNode(value.term, test); }

    return (value.condition === 'core:any_of' || value.condition === 'core:all_of') && someLootNode(value.terms, test);
  }

  if (value.function !== undefined) {
    return someLootNode(value.conditions, test) || (value.function === 'core:filtered'
      && (someLootNode(value.on_pass, test) || someLootNode(value.on_fail, test)));
  }

  return ['pools', 'entries', 'children', 'steps', 'entryConditions', 'conditions', 'functions', 'modify_drops'].some(field => someLootNode(value[field], test));
}

/** Publish native paths as owned table IDs so older loot providers can read the same registry. */
export function publishNativeLootReferences(value: PublishedLoot, owner: string): PublishedLoot {
  const pathOf = (node: LootRecord): string | undefined => node.type === 'loot_table' || node.type === 'minecraft:loot_table'
    ? nativeLootTablePath(node.name)
    : undefined;

  if (!someLootNode(Object.values(value), node => pathOf(node) !== undefined)) { return value; }

  const publication: PublishedLoot = JSON.parse(JSON.stringify(value));
  const ids = new Set(publication.tables?.map(table => table.id));
  const references = new Map<string, NativeLootPlan>();

  someLootNode(Object.values(publication), (node) => {
    const path = pathOf(node);

    if (!path) { return false; }

    const id = `${owner}:__native/${Array.from(path, character => character.charCodeAt(0).toString(16).padStart(2, '0')).join('')}`;

    if (!references.has(id)) {
      if (ids.has(id)) { throw new TypeError(`native loot reference conflicts with table '${id}'`); }

      references.set(id, { id, path, steps: [], contextual: true });
    }

    node.name = id;

    return false;
  });
  publication.tables = [...(publication.tables ?? []), ...references.values()];

  return publication;
}
