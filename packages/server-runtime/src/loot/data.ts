import type {
  EntityEquipmentSlot, LootCondition as NativeCondition, LootFunction as NativeFunction, LootPool as NativePool,
  LootTableDocument, LootTableEntry as NativeEntry, NativeLootConditionMap, NativeLootFunctionMap,
} from '@bedrock-core/bedrock-types';
import type { Entity, EntityComponentTypes, ItemStack, Vector3 } from '@minecraft/server';
import { hasOwnKey, isRecord } from '../guards.js';
import support from './support.json' with { type: 'json' };

type PopulatedPool = Extract<NativePool, { entries: unknown[] }>;
export type LootRange = number | { min: number; max: number };
type IntegerBounds = number | { min?: number; max?: number };
type ItemFilter = NativeLootConditionMap['match_tool'];
export type LootActor = 'this' | 'attacker';
type EntityComponentId = `${EntityComponentTypes}`;
export type EntityValueComponent = keyof typeof support.entityValueComponents;
type EntityPropertyValue = Exclude<ReturnType<Entity['getProperty']>, undefined>;
type ComponentId = `${string}:${string}`;
type Target<Id extends string> = string | { has_component: Id };
type ItemComponentCondition = { condition: 'core:has_component'; target: 'item'; component: ComponentId };
type OnItem<C> = C | ItemComponentCondition
  | { condition: 'core:all_of' | 'core:any_of'; terms: OnItem<C>[] }
  | { condition: 'core:not'; term: OnItem<C> };

/** Extend these maps by declaring each namespaced handler's JSON payload. */
export interface LootConditionRegistry {}
export interface LootFunctionRegistry {}

type Nodes<Registry, Key extends string> = {
  [Id in keyof Registry & string]: Readonly<Registry[Id]> & Record<Key, Id>;
}[keyof Registry & string];

type AuthoredCondition<T extends NativeCondition = NativeCondition> = T extends unknown
  ? Omit<T, 'condition'> & { condition: T['condition'] | `minecraft:${T['condition']}` } : never;

type ScriptNodes<Support, Payloads extends { [Id in keyof Support]: { [Field in keyof Support[Id]]?: unknown } }, Key extends string> = {
  [Id in keyof Support & string]: Extract<AuthoredCondition | NativeFunction, Record<Key, Id | `minecraft:${Id}`>>
    & Required<Pick<Payloads[Id], keyof Support[Id] & keyof Payloads[Id]>>;
}[keyof Support & string];

type ExtendedCondition<Extra = never> = Nodes<LootConditionRegistry, 'condition'>
  | { condition: 'core:entity_component_value'; target: LootActor; component: EntityValueComponent; value: number }
  | { condition: 'core:entity_property'; target: LootActor; property: ComponentId; value: EntityPropertyValue }
  | { condition: 'core:entity_name'; target: LootActor; name: string }
  | { condition: 'core:has_component'; target: LootActor; component: EntityComponentId }
  | { condition: 'core:has_component'; target: 'block' | 'tool'; component: ComponentId }
  | { condition: 'core:killer_has_tag' | 'core:entity_has_tag'; tag: string }
  | { condition: 'core:block_state'; state: string; value: boolean | number | string }
  | { condition: 'core:dimension'; dimension: string }
  | { condition: 'core:entity_scores'; entity: LootActor; scores: Record<string, IntegerBounds> }
  | { condition: 'core:table_bonus'; enchantment: string; chances: number[] }
  | { condition: 'core:time_check'; clock?: 'minecraft:overworld'; value: IntegerBounds; period?: number }
  | { condition: 'core:ref'; name: string }
  | { condition: 'core:all_of' | 'core:any_of'; terms: ScriptCondition<Extra>[] }
  | { condition: 'core:not'; term: ScriptCondition<Extra> };

type ScriptCondition<Extra> = ExtendedCondition<Extra> | ScriptNodes<typeof support.conditions, NativeLootConditionMap, 'condition'> | Extra;
export type ScriptLootCondition = ScriptCondition<never>;
type EntityCondition = ScriptCondition<ScriptNodes<typeof support.entityConditions, NativeLootConditionMap, 'condition'>>;
export type LootCondition = AuthoredCondition | ExtendedCondition;

type BonusFormula = { formula: 'minecraft:ore_drops' }
  | { formula: 'minecraft:uniform_bonus_count'; parameters: { bonusMultiplier: number } }
  | { formula: 'minecraft:binomial_with_bonus_count'; parameters: { extra: number; probability: number } };
type ExtendedFunction = Nodes<LootFunctionRegistry, 'function'> | { function: 'core:set_item'; item: string }
  | { function: 'core:discard' } | { function: 'core:ref'; name: string }
  | { function: 'core:limit_count'; limit: IntegerBounds }
  | { function: 'core:copy_name'; source: LootActor }
  | ({ function: 'core:apply_bonus'; enchantment: string } & BonusFormula);
interface FilteredFunction<C> {
  function: 'core:filtered';
  item_filter: ItemFilter;
  on_pass?: ScriptFunction<C> | ScriptFunction<C>[];
  on_fail?: ScriptFunction<C> | ScriptFunction<C>[];
  conditions?: OnItem<C>[];
}
type WithConditions<T, Condition> = T extends unknown ? Omit<T, 'conditions'> & { conditions?: Condition[] } : never;
type ScriptCount<T> = T extends { function: 'set_count' | 'minecraft:set_count' } ? T & { count: LootRange } : T;
type ScriptFunction<C> = WithConditions<ScriptCount<ScriptNodes<typeof support.functions, NativeLootFunctionMap, 'function'>> | ExtendedFunction, OnItem<C>> | FilteredFunction<C>;
export type ScriptLootFunction = ScriptFunction<ScriptLootCondition>;
export type LootFunction = WithConditions<NativeFunction, OnItem<LootCondition>> | WithConditions<ExtendedFunction, OnItem<ScriptLootCondition>> | FilteredFunction<ScriptLootCondition>;

export interface LootEntry extends Omit<NativeEntry, 'pools' | 'functions' | 'conditions'> {
  pools?: LootPool[];
  conditions?: LootCondition[];
  functions?: LootFunction[];
}

type AlternativesType = 'alternatives' | 'minecraft:alternatives' | 'core:alternatives';
interface CompositeEntry<Entry, Condition> {
  type: AlternativesType | 'core:group';
  children: Entry[];
  conditions?: Condition[];
}
type TableEntry = LootEntry | CompositeEntry<TableEntry, LootCondition>;

export type LootPool = (Omit<PopulatedPool, 'entries' | 'conditions'> & { entries: TableEntry[]; conditions?: LootCondition[] })
  | Exclude<NativePool, PopulatedPool>;

/** A native table at any path under loot_tables. The optional ID gives the table a public name. */
export interface LootTable extends Omit<LootTableDocument, 'pools'> {
  id?: string;
  format_version?: string;
  pools?: LootPool[];
}

export type LootEquipmentSlot = keyof typeof support.equipmentSlots;

export function equipmentSlot(value: unknown): EntityEquipmentSlot | undefined {
  return hasOwnKey(support.equipmentSlots, value) ? value : undefined;
}

type NativeItemConditionId = keyof typeof support.nativeItemConditions;
type NativeOnlyItemConditionId = Exclude<NativeItemConditionId, keyof typeof support.conditions>;
type ItemCondition = Extract<ScriptLootCondition, { condition: NativeItemConditionId | `minecraft:${NativeItemConditionId}` }>
  | Extract<AuthoredCondition, { condition: NativeOnlyItemConditionId | `minecraft:${NativeOnlyItemConditionId}` }>;
type ItemFunction = WithConditions<
  ScriptNodes<typeof support.nativeItemFunctions, NativeLootFunctionMap, 'function'> | ScriptCount<ScriptNodes<typeof support.functions, NativeLootFunctionMap, 'function'>>,
  ItemCondition
>;
type BonusEntry<C> = CompositeEntry<BonusEntry<C>, C> | (Pick<NativeEntry, 'weight'> & { conditions?: C[] } & (
  { type: 'item' | 'minecraft:item'; name: string; functions?: (ScriptFunction<C> | ItemFunction)[] }
  | { type: 'loot_table' | 'minecraft:loot_table'; name: string; functions?: ScriptFunction<C>[] }
  | { type: 'empty' | 'minecraft:empty'; functions?: ScriptFunction<C>[] }
));
interface BonusPool<C> { rolls?: LootRange; conditions?: C[]; entries: BonusEntry<C>[] }

export type LootModifier = {
  id: string;
  priority?: number;
} & ({
  target: { source: 'entity_death' | 'entity_drop'; entity: Target<EntityComponentId> };
  conditions?: EntityCondition[];
  pools?: BonusPool<EntityCondition>[];
  modify_drops?: { match: { item: string }; conditions?: EntityCondition[]; functions: ScriptFunction<EntityCondition>[] }[];
} | {
  target: { source: 'block_break'; block: Target<ComponentId> };
  conditions?: ScriptLootCondition[];
  pools?: BonusPool<ScriptLootCondition>[];
  /** A player break supplies the broken permutation and tool, but no native item entities. */
  modify_drops?: never;
} | {
  /** Fill an empty slot, or replace the named item already in it. */
  target: { source: 'entity_equipment'; entity: Target<EntityComponentId>; slot: LootEquipmentSlot; item?: string };
  conditions?: EntityCondition[];
  /** Public ID of a native gear table. Bedrock rolls directly into the slot. */
  table: string;
  pools?: never;
  modify_drops?: never;
});

export interface LootPredicate { id: string; conditions: OnItem<ScriptLootCondition>[] }
export interface LootItemModifier { id: string; functions: ScriptLootFunction[] }
export interface LootData {
  modifiers?: LootModifier[];
  predicates?: LootPredicate[];
  item_modifiers?: LootItemModifier[];
  tables?: (LootTable & { id: string })[];
}

export interface LootContext {
  readonly entity?: string;
  readonly entityName?: string;
  readonly entityScores?: Readonly<Record<string, number>>;
  /** Presence of the requested Script API components on the subject at the event. */
  readonly entityComponents?: Readonly<Record<string, boolean>>;
  readonly entityComponentValues?: Readonly<Partial<Record<EntityValueComponent, number | null>>>;
  readonly entityProperties?: Readonly<Partial<Record<string, EntityPropertyValue | null>>>;
  /** Baby state of the mob when an entity loot event was captured. */
  readonly isBaby?: boolean;
  readonly dimension?: string;
  /** Loaded position for a script-initiated roll that transfers a native stack between addons. */
  readonly origin?: Vector3;
  readonly block?: string;
  readonly blockStates?: Readonly<Record<string, boolean | number | string>>;
  /** Presence on the original block permutation, captured before a successful player break. */
  readonly blockComponents?: Readonly<Record<string, boolean>>;
  /** Player's main-hand stack at the death event, the pre-break mining stack, or the tool supplied for an explicit roll. */
  readonly tool?: ItemStack;
  readonly killer?: string;
  readonly killerName?: string;
  readonly killerScores?: Readonly<Record<string, number>>;
  readonly killerComponents?: Readonly<Record<string, boolean>>;
  readonly killerComponentValues?: LootContext['entityComponentValues'];
  readonly killerProperties?: LootContext['entityProperties'];
  readonly killerTags?: readonly string[];
  readonly entityTags?: readonly string[];
}

export const lootKinds = ['modifiers', 'predicates', 'item_modifiers', 'tables'] as const;
export type LootKind = typeof lootKinds[number];
export type LootRecord = Record<string, unknown>;
export type PublishedLoot = Partial<Record<LootKind, (LootRecord & { id: string })[]>>;
export const lootId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value);

export function record(value: unknown): LootRecord {
  if (!isRecord(value)) { throw new TypeError('expected an object'); }

  return value;
}

export function fields(value: LootRecord, allowed: readonly string[]): void {
  const unsupported = Object.keys(value).find(key => !allowed.includes(key));

  if (unsupported !== undefined) { throw new TypeError(`unsupported loot field '${unsupported}'`); }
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

function json(value: unknown, depth: number): boolean {
  if (depth > 32) { return false; }

  if (value === null || typeof value === 'string' || typeof value === 'boolean') { return true; }

  if (typeof value === 'number') { return Number.isFinite(value); }

  if (Array.isArray(value)) { return value.every(entry => json(entry, depth + 1)); }

  return isRecord(value) && Object.values(value).every(entry => json(entry, depth + 1));
}

export function isLootData(value: unknown): value is PublishedLoot {
  return isRecord(value) && Object.keys(value).every(kind => lootKinds.some(allowed => allowed === kind))
    && lootKinds.every((kind) => {
      const records = value[kind];

      if (records === undefined) { return true; }

      return Array.isArray(records) && records.every(entry => isRecord(entry) && lootId(entry.id) && json(entry, 0))
        && new Set(records.map(entry => entry.id)).size === records.length;
    });
}
