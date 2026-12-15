import type {
  LootCondition as NativeCondition, LootFunction as NativeFunction, LootPool as NativePool, LootTableDocument,
  LootTableEntry as NativeEntry, NativeLootFunctionMap,
} from '@bedrock-core/bedrock-types';
import type support from '@bedrock-core/server-runtime/loot/support.json';
import type {
  AuthoredCondition, CompositeEntry, ExtendedCondition, ExtendedFunction, FilteredFunction, LootModifier as RuntimeLootModifier,
  OnItem, ScriptCount, ScriptLootCondition, ScriptNodes, WithConditions,
} from '@bedrock-core/server-runtime/loot/types';

export type { LootItemModifier, LootPredicate } from '@bedrock-core/server-runtime/loot';

type PopulatedPool = Extract<NativePool, { entries: unknown[] }>;
export type LootCondition = AuthoredCondition<NativeCondition> | ExtendedCondition;
export type LootFunction = WithConditions<NativeFunction, OnItem<LootCondition>>
  | WithConditions<ExtendedFunction, OnItem<ScriptLootCondition>> | FilteredFunction<ScriptLootCondition>;

export interface LootEntry extends Omit<NativeEntry, 'pools' | 'functions' | 'conditions'> {
  pools?: LootPool[];
  conditions?: LootCondition[];
  functions?: LootFunction[];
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

type NativeItemConditionId = keyof typeof support.nativeItemConditions;
type NativeOnlyItemConditionId = Exclude<NativeItemConditionId, keyof typeof support.conditions>;
type ItemCondition = Extract<ScriptLootCondition, { condition: NativeItemConditionId | `minecraft:${NativeItemConditionId}` }>
  | Extract<AuthoredCondition<NativeCondition>, { condition: NativeOnlyItemConditionId | `minecraft:${NativeOnlyItemConditionId}` }>;
type ItemFunction = WithConditions<
  ScriptNodes<typeof support.nativeItemFunctions, NativeLootFunctionMap, 'function'> | ScriptCount<ScriptNodes<typeof support.functions, NativeLootFunctionMap, 'function'>>,
  ItemCondition
>;
export type LootModifier = RuntimeLootModifier<ItemFunction>;
