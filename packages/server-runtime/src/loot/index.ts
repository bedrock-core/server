import type { Declaration, Installation } from '../library';
import { core, type Runtime } from '../runtime';
import { installLoot, type LootOptions, type LootService } from './service';

export type {
  LootCondition,
  LootConditionRegistry,
  LootContext,
  LootData,
  LootEntry,
  LootEquipmentSlot,
  LootFunction,
  LootFunctionRegistry,
  LootItemModifier,
  LootModifier,
  LootPool,
  LootPredicate,
  LootRange,
  LootTable,
  ScriptLootCondition,
  ScriptLootFunction,
} from './data';

export type { LootOptions, LootService } from './service';

/** Read or install loot for a registered addon. Before registration, returns undefined. */
export function getLoot(runtime: Runtime = core): LootService | undefined {
  return runtime.service('core:loot') ?? (runtime.registered ? runtime.install(installLoot()) : undefined);
}

/** Declare optional local loot definitions and handlers in core.register({ manifest, loot: registerLoot(options) }). */
export function registerLoot(options: LootOptions): Declaration<LootService> {
  return { install(runtime, lifetime): Installation<LootService> {
    const service = runtime.service('core:loot') ?? runtime.install(installLoot());

    service.configure(options, lifetime);

    return { value: service };
  } };
}
