import { isRecord } from '../guards.ts';
import support from './support.json' with { type: 'json' };

export const lootMarker = '§0@bedrock-core/loot/';
export const lootTransferName = '__core_loot_transfer_v1';
export const lootTransferSlots = { item: 0, tool: 1, size: 2 } as const;
export const lootModifierTargets = {
  entity_death: 'entity',
  entity_drop: 'entity',
  block_break: 'block',
  entity_equipment: 'entity',
} as const satisfies Record<import('./data.ts').LootModifier['target']['source'], 'block' | 'entity'>;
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
};

export const lootId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value);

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
