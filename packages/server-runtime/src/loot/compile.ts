import { ItemStack, ItemTypes, TicksPerDay, world, type Entity } from '@minecraft/server';
import { hasOwnKey } from '../guards';
import { lootMarker, lootModifierTargets, nativeLootTablePath } from './contract';
import { readNativeLootPools } from './native-table';
import { fields, lootId, lootKinds, record, type LootContext, type LootKind, type LootModifier, type LootRecord, type PublishedLoot } from './data';
import { matchItem, matchTool, toolLevel } from './tool';
import { bonusFormula, integer, integerBounds, maxLootCount, probability } from './numbers';
import { readLore, replaceLootItem } from './replacement';
import { equipmentRules } from './equipment';
import { componentCondition, entityValueCondition, lootTarget } from './components';
import { lootActor } from './scores';
import type support from './support.json';

import { each, every, forkContext, next, synchronousRolls, type Result } from './evaluation';

type Condition = (context: LootContext, random?: () => number, item?: ItemStack) => Result<boolean>;
type Roll = (context: LootContext) => Result<Stack[]>;
interface Stack { item: ItemStack; amount: number; changed: boolean }
type Transform = (stack: Stack, context: LootContext) => Result<void>;

export interface LootExtensions {
  /** Implementations for native deliveries and explicit rolls in the owning script realm. */
  conditions?: Record<string, (node: Readonly<LootRecord>) => Condition>;
  functions?: Record<string, (node: Readonly<LootRecord>) => (item: ItemStack, context: LootContext) => ItemStack | undefined>;
}

export interface HandlerRouter {
  condition(author: string, node: LootRecord, context: LootContext): Result<boolean>;
  transform(author: string, node: LootRecord, item: ItemStack, context: LootContext): Result<ItemStack | undefined>;
}

export interface DropRule {
  readonly id: string;
  readonly target: ReturnType<typeof lootTarget>;
  readonly source: LootModifier['target']['source'];
  readonly priority: number;
  readonly matches: Condition;
  readonly roll: Roll;
  readonly canModify: (type: string) => boolean;
  readonly modify: Transform;
  readonly equip?: (entity: Entity) => void;
}

interface CompiledLoot {
  rules(report: (id: string, error: unknown) => void): DropRule[];
  roll(id: string, context: LootContext): ItemStack[];
  rollAsync(id: string, context: LootContext): Promise<ItemStack[]>;
  finish(item: ItemStack, key: string, context: LootContext): Result<ItemStack[]>;
}

export function lootMark(item: ItemStack): string | undefined {
  const line = item.getLore()[0];

  if (!line?.startsWith(lootMarker)) { return undefined; }

  const key = line.slice(lootMarker.length);

  return /^[a-z0-9_.-]+:[a-z0-9_./-]+#[a-f0-9]{16}\/(?:roll|gate|item)\/\d+$/.test(key) ? key : undefined;
}

function unmark(item: ItemStack): ItemStack {
  const clean = item.clone();

  clean.setLore(readLore(item).slice(1));

  return clean;
}

/** Keep an already-earned native item if its optional transformation cannot resolve. */
export function recoverLootItem(item: ItemStack, key: string): ItemStack[] {
  return /\/item\/\d+$/.test(key) ? [unmark(item)] : [];
}

function invalid(message: string): never { throw new TypeError(message); }

function list(value: unknown): unknown[] {
  return value === undefined ? [] : requiredList(value);
}

function requiredList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid('expected an array');
}

function hasTag(value: unknown, field: 'killerTags' | 'entityTags'): Condition {
  const tag = string(value);

  return context => context[field]?.includes(tag) === true;
}

function string(value: unknown): string { return typeof value === 'string' ? value : invalid('expected a string'); }

function identifier(value: unknown): string { return lootId(value) ? value : invalid('expected a namespaced ID'); }

function range(value: unknown, max: number): () => number {
  if (typeof value === 'number') {
    const count = integer(value, 0, max);

    return () => count;
  }

  const bounds = record(value);
  const min = integer(bounds.min, 0, max);
  const upper = integer(bounds.max, min, max);

  return () => min + Math.floor(Math.random() * (upper - min + 1));
}

const nativeConditions: Record<keyof typeof support.conditions | keyof typeof support.entityConditions, (node: LootRecord) => Condition> = {
  match_tool: matchTool,
  is_baby: (): Condition => context => context.isBaby ?? invalid('is_baby requires the original mob'),
  killed_by_player: (): Condition => context => context.killer === 'minecraft:player',
  killed_by_player_or_pets: (): Condition => context => context.killer === 'minecraft:player'
    || (!!context.killer && context.killerComponents?.['minecraft:is_tamed'] === true),
  random_chance(node): Condition {
    const chance = probability(node.chance);

    return (_context, random = Math.random) => random() < chance;
  },
  random_chance_with_looting(node): Condition {
    const chance = probability(node.chance);
    const multiplier = node.looting_multiplier;
    const level = toolLevel('minecraft:looting');

    if (typeof multiplier !== 'number' || !Number.isFinite(multiplier)) { return invalid('looting_multiplier must be a finite number'); }

    return (context, random = Math.random) => random() < chance + multiplier * level(context.tool);
  },
};

const nativeFunctions: Record<keyof typeof support.functions, (node: LootRecord) => Transform> = {
  set_count(node): Transform {
    const count = range(node.count, maxLootCount);
    const add = node.add === true;

    return (stack) => { stack.amount = Math.min(maxLootCount, (add ? stack.amount : 0) + count()); stack.changed = true; };
  },
  looting_enchant(node): Transform {
    const count = typeof node.count === 'number' ? { min: node.count, max: node.count } : record(node.count);
    const { min, max } = count;
    const level = toolLevel('minecraft:looting');

    fields(count, ['min', 'max']);

    if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
      return invalid('looting_enchant count must be a nonnegative finite range');
    }

    return (stack, context) => {
      const looting = level(context.tool);

      if (looting === 0) { return; }

      const bonus = Math.round((min + Math.random() * (max - min)) * looting);
      const amount = Math.min(maxLootCount, stack.amount + bonus);

      if (amount !== stack.amount) { stack.amount = amount; stack.changed = true; }
    };
  },
  set_name(node): Transform {
    const name = string(node.name);

    return (stack) => { stack.item.nameTag = name; stack.changed = true; };
  },
  set_lore(node): Transform {
    const lore = requiredList(node.lore).map(string);

    return (stack) => { stack.item.setLore(lore); stack.changed = true; };
  },
};

export function materialize({ item, amount }: Stack): ItemStack[] {
  const stacks: ItemStack[] = [];

  for (let remaining = amount; remaining > 0;) {
    const stack = item.clone();

    stack.amount = Math.min(remaining, stack.maxAmount);
    remaining -= stack.amount;
    stacks.push(stack);
  }

  return stacks;
}

/** Compile the active publication and cache named dependencies for rolls and deliveries. */
export function compileLoot(data: readonly PublishedLoot[], extensions: LootExtensions = {}, router?: HandlerRouter): CompiledLoot {
  const definitions = Object.fromEntries(lootKinds.map(kind => [kind, new Map(data.flatMap(bundle => (bundle[kind] ?? []).map(entry => [entry.id, entry] as const)))]));
  const equipment = equipmentRules(definitions.tables);
  const predicates = new Map<string, Condition>();
  const itemPredicates = new Map<string, Condition>();
  const modifiers = new Map<string, Transform>();
  const tables = new Map<string, Roll>();
  const nativeTables = new Map<string, Roll>();
  const visiting = new Set<string>();
  const ancestors = new WeakMap<LootContext, Set<string>>();
  let author = '';

  function within<T>(id: string, build: () => T): T {
    const previous = author;

    author = id.split(':')[0];

    try { return build(); } finally { author = previous; }
  }

  const gates = new WeakMap<LootContext, Map<string, Result<boolean>>>();
  const steps = new Map<string, LootRecord>();
  const prepared = new Map<string, (item: ItemStack, context: LootContext) => Result<Stack[]>>();

  for (const definition of definitions.tables.values()) {
    for (const value of list(definition.steps)) {
      const step = record(value);

      if (typeof step.key === 'string' && step.key.startsWith(definition.id + '#')) { steps.set(step.key, step); }
    }
  }

  function reference<T>(kind: LootKind, id: string, cache: Map<string, T>, build: (definition: LootRecord) => T): T {
    const key = `${kind}/${id}`;
    const cached = cache.get(id);

    if (cached) { return cached; }

    if (visiting.has(key)) { return invalid(`cyclic loot reference ${key}`); }

    const definition = definitions[kind].get(id);

    if (!definition) { return invalid(`missing loot reference ${key}`); }

    visiting.add(key);

    try {
      const result = within(id, () => build(definition));

      cache.set(id, result);

      return result;
    } finally { visiting.delete(key); }
  }

  function table(id: string): Roll {
    return reference('tables', id, tables, (definition) => {
      if (typeof definition.path !== 'string') { return pools(requiredList(definition.pools)); }

      if (definition.contextual === true) { return nativeTable(definition.path); }

      const nativePath = definition.path;

      return (context) => {
        if (context.tool && typeof definition.toolError === 'string') { return invalid('Cannot explicitly roll ' + id + ' with a tool: ' + definition.toolError); }

        const path = context.tool && typeof definition.toolPath === 'string' ? definition.toolPath : nativePath;

        const lineage = ancestors.get(context);

        if (lineage?.has(id)) { return invalid(`cyclic loot reference tables/${id}`); }

        const nested = forkContext(context);

        ancestors.set(nested, new Set([...(lineage ?? []), id]));
        const manager = world.getLootTableManager();
        const native = manager.getLootTable(path);

        if (!native) { return invalid(`missing native loot table '${path}'`); }

        const output: Stack[] = [];

        return next(each(manager.generateLootFromTable(native, context.tool) ?? [], (item) => {
          const key = lootMark(item);

          if (key) { return next(finish(item, key, nested), (stacks) => { output.push(...stacks); }); }

          output.push({ item, amount: item.amount, changed: false });
        }), () => output);
      };
    });
  }

  function nativeTable(path: string): Roll {
    return (context) => {
      const lineage = ancestors.get(context);

      if (lineage?.has(path)) { return invalid(`cyclic native loot reference ${path}`); }

      let compiled = nativeTables.get(path);

      if (!compiled) {
        const native = world.getLootTableManager().getLootTable(path);

        if (!native) { return invalid(`missing native loot table '${path}'`); }

        compiled = pools(readNativeLootPools(native));
        nativeTables.set(path, compiled);
      }

      const nested = forkContext(context);

      ancestors.set(nested, new Set([...(lineage ?? []), path]));

      return compiled(nested);
    };
  }

  function condition(value: unknown, onItem: boolean): Condition {
    const node = record(value);

    const name = typeof node.condition === 'string' ? node.condition.replace(/^minecraft:/, '') : node.condition;

    if (hasOwnKey(nativeConditions, name)) { return nativeConditions[name](node); }

    switch (node.condition) {
      case 'core:has_component': return componentCondition(node, onItem);
      case 'core:entity_component_value': case 'core:entity_property': return entityValueCondition(node);

      case 'core:entity_name': {
        fields(node, ['condition', 'target', 'name']);
        const key = lootActor(node.target) === 'this' ? 'entityName' : 'killerName';
        const name = string(node.name);

        return context => context[key] === name;
      }

      case 'core:killer_has_tag': return hasTag(node.tag, 'killerTags');
      case 'core:entity_has_tag': return hasTag(node.tag, 'entityTags');

      case 'core:block_state': {
        const state = string(node.state);
        const value = node.value;

        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') { return invalid('expected a block state value'); }

        return context => context.blockStates?.[state] === value;
      }

      case 'core:dimension': {
        const dimension = identifier(node.dimension);

        return context => context.dimension === dimension;
      }

      case 'core:entity_scores': {
        fields(node, ['condition', 'entity', 'scores']);
        const subject = lootActor(node.entity) === 'this';
        const tests = Object.entries(record(node.scores)).map(([objective, value]) => ({
          objective, ...integerBounds(value, -0x80000000, 0x7fffffff),
        }));

        return (context) => {
          if (!(subject ? context.entity : context.killer)) { return false; }

          const scores = subject ? context.entityScores : context.killerScores;

          return tests.every(({ objective, min, max }) => {
            const score = scores?.[objective];

            return typeof score === 'number' && score >= min && score <= max;
          });
        };
      }

      case 'core:table_bonus': {
        fields(node, ['condition', 'enchantment', 'chances']);
        const level = toolLevel(identifier(node.enchantment));
        const chances = requiredList(node.chances).map(probability);

        if (!chances.length) { return invalid('table_bonus requires at least one chance'); }

        return (context, random = Math.random) => random() < chances[Math.min(level(context.tool), chances.length - 1)];
      }

      case 'core:time_check': {
        fields(node, ['condition', 'clock', 'period', 'value']);

        if (node.clock !== undefined && node.clock !== 'minecraft:overworld') { return invalid('time_check supports the minecraft:overworld clock'); }

        const { min, max } = integerBounds(node.value, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
        const period = node.period === undefined ? undefined : integer(node.period, 1, Number.MAX_SAFE_INTEGER);

        return () => {
          const time = world.getDay() * TicksPerDay + world.getTimeOfDay();
          const value = period === undefined ? time : time % period;

          return value >= min && value <= max;
        };
      }

      case 'core:ref': return reference('predicates', identifier(node.name), onItem ? itemPredicates : predicates,
        definition => conditions(requiredList(definition.conditions), onItem));
      case 'core:all_of': return conditions(requiredList(node.terms), onItem);

      case 'core:any_of': {
        const terms = requiredList(node.terms).map(term => condition(term, onItem));

        return (context, random, item) => every(terms, term => term(context, random, item), true);
      }

      case 'core:not': {
        const term = condition(node.term, onItem);

        return (context, random, item) => next(term(context, random, item), value => !value);
      }

      default: {
        if (typeof node.condition === 'string' && (!node.condition.includes(':') || node.condition.startsWith('minecraft:'))) {
          return invalid(`native condition '${node.condition}' requires the original Bedrock roll`);
        }

        const id = identifier(node.condition);

        const declaringAddon = author;

        if (router) { return context => router.condition(declaringAddon, node, context); }

        return Object.hasOwn(extensions.conditions ?? {}, id) ? extensions.conditions![id](node) : invalid(`unknown loot condition ${id}`);
      }
    }
  }

  function conditions(value: unknown, onItem = false): Condition {
    const terms = list(value).map(term => condition(term, onItem));

    return (context, random, item) => every(terms, test => test(context, random, item));
  }

  function transform(node: LootRecord): Transform {
    const name = typeof node.function === 'string' ? node.function.replace(/^minecraft:/, '') : node.function;

    if (hasOwnKey(nativeFunctions, name)) { return nativeFunctions[name](node); }

    switch (node.function) {
      case 'core:copy_name': {
        fields(node, ['function', 'conditions', 'source']);
        const subject = lootActor(node.source) === 'this';

        return (stack, context) => {
          const name = subject ? context.entityName : context.killerName;

          if (name && name !== stack.item.nameTag) { stack.item.nameTag = name; stack.changed = true; }
        };
      }

      case 'core:limit_count': {
        fields(node, ['function', 'conditions', 'limit']);
        const bounds = integerBounds(node.limit, -0x80000000, 0x7fffffff);
        const min = Math.max(0, Math.min(maxLootCount, bounds.min));
        const max = Math.max(0, Math.min(maxLootCount, bounds.max));

        return (stack) => {
          const amount = Math.min(max, Math.max(min, stack.amount));

          if (amount !== stack.amount) { stack.amount = amount; stack.changed = true; }
        };
      }

      case 'core:apply_bonus': {
        fields(node, ['function', 'conditions', 'enchantment', 'formula', 'parameters']);
        const level = toolLevel(identifier(node.enchantment));
        const bonus = bonusFormula(node.formula, node.parameters);

        return (stack, context) => {
          if (!context.tool) { return; }

          const amount = Math.min(maxLootCount, bonus(stack.amount, level(context.tool)));

          if (amount !== stack.amount) { stack.amount = amount; stack.changed = true; }
        };
      }

      case 'core:filtered': {
        fields(node, ['function', 'conditions', 'item_filter', 'on_pass', 'on_fail']);
        const filter = record(node.item_filter);

        fields(filter, ['item', 'count', 'durability', 'enchantments', 'minecraft:match_tool_filter_all', 'minecraft:match_tool_filter_any', 'minecraft:match_tool_filter_none']);
        const matches = matchItem(filter);
        const branch = (value: unknown): Transform => functions(value === undefined || Array.isArray(value) ? value : [value]);
        const pass = branch(node.on_pass);
        const fail = branch(node.on_fail);

        return (stack, context) => (matches(stack.item, stack.amount) ? pass : fail)(stack, context);
      }

      case 'core:set_item': {
        const id = identifier(node.item);

        if (!ItemTypes.get(id)) { return invalid(`unknown loot item ${id}`); }

        return (stack) => {
          if (stack.item.typeId !== id) { stack.item = replaceLootItem(stack.item, id); stack.changed = true; }
        };
      }

      case 'core:discard': return (stack) => { stack.amount = 0; stack.changed = true; };

      case 'core:ref': return reference('item_modifiers', identifier(node.name), modifiers, definition => functions(requiredList(definition.functions)));

      default: {
        if (typeof node.function === 'string' && (!node.function.includes(':') || node.function.startsWith('minecraft:'))) {
          return invalid(`native function '${node.function}' requires the original Bedrock roll`);
        }

        const id = identifier(node.function);
        const declaringAddon = author;
        const apply = router
          ? (item: ItemStack, context: LootContext): Result<ItemStack | undefined> => router.transform(declaringAddon, node, item, context)
          : Object.hasOwn(extensions.functions ?? {}, id) ? extensions.functions![id](node) : invalid(`unknown loot function ${id}`);

        return (stack, context) => {
          const type = stack.item.typeId;
          const amount = Math.max(1, Math.min(stack.item.maxAmount, stack.amount));

          stack.item.amount = amount;

          return next(apply(stack.item, context), (item) => {
            // A metadata-only callback sees one physical stack of a potentially larger reward.
            if (!item || item.typeId !== type || item.amount !== amount) { stack.amount = item?.amount ?? 0; }

            if (item) { stack.item = item; }

            stack.changed = true;
          });
        };
      }
    }
  }

  function functions(value: unknown): Transform {
    const steps = list(value).map((entry) => {
      const node = record(entry);

      return { matches: conditions(node.conditions, true), apply: transform(node) };
    });

    return (stack, context) => each(steps, (step) => {
      if (stack.amount > 0) { return next(step.matches(context, undefined, stack.item), matched => matched ? step.apply(stack, context) : undefined); }
    });
  }

  interface Choice { weight: number; roll: Roll; apply: Transform }
  type Expand = (context: LootContext, choices: Choice[]) => Result<boolean>;

  function expandEntry(input: unknown, nested: boolean): Expand {
    const data = record(input);
    const type = string(data.type).replace(/^minecraft:/, '');
    const matches = conditions(data.conditions);
    const alternatives = type === 'alternatives' || type === 'core:alternatives';

    if (alternatives || type === 'core:group') {
      fields(data, ['type', 'conditions', 'children']);
      const children = requiredList(data.children).map(child => expandEntry(child, true));

      return (context, choices) => next(matches(context), (ok) => {
        if (!ok) { return false; }

        if (alternatives || children.length === 1) { return every(children, child => child(context, choices), true); }

        return next(each(children, child => next(child(context, choices), () => undefined)), () => true);
      });
    }

    fields(data, type === 'loot_table' ? ['type', 'name', 'pools', 'weight', 'conditions', 'functions'] : ['type', 'name', 'weight', 'conditions', 'functions']);
    const weight = integer(data.weight ?? 1, 0, 0x7fffffff);
    let roll: Roll;

    if (type === 'empty') { roll = (): Stack[] => []; } else if (type === 'loot_table') {
      if (data.pools !== undefined) {
        if (data.name !== undefined) { return invalid('loot table cannot have both a name and inline pools'); }

        roll = pools(requiredList(data.pools));
      } else {
        const path = nativeLootTablePath(data.name);

        roll = path ? nativeTable(path) : table(identifier(data.name));
      }
    } else if (type === 'item') {
      const id = identifier(data.name);

      if (!ItemTypes.get(id)) { return invalid(`unknown loot item ${id}`); }

      roll = (): Stack[] => [{ item: new ItemStack(id), amount: 1, changed: true }];
    } else { return invalid('unknown loot entry type'); }

    const choice = { weight, roll, apply: functions(data.functions) };

    if (!weight && !nested) { return () => false; }

    return (context, choices) => next(matches(context), (ok) => {
      if (ok && weight > 0) { choices.push(choice); }

      return ok;
    });
  }

  function pools(value: unknown): Roll {
    const compiled = list(value).map((pool) => {
      const node = record(pool);

      fields(node, ['rolls', 'conditions', 'entries']);

      return { matches: conditions(node.conditions), rolls: range(node.rolls ?? 1, 255), entries: requiredList(node.entries).map(entry => expandEntry(entry, false)) };
    });

    return (context) => {
      const output: Stack[] = [];

      return next(each(compiled, pool => next(pool.matches(context), (matched) => {
        if (!matched) { return; }

        return each(Array.from({ length: pool.rolls() }), () => {
          const eligible: Choice[] = [];

          return next(each(pool.entries, entry => next(entry(context, eligible), () => undefined)), () => {
            let selected = Math.random() * eligible.reduce((total, entry) => total + entry.weight, 0);
            const entry = eligible.find(candidate => (selected -= candidate.weight) < 0);

            if (entry) {
              return next(entry.roll(context), stacks => each(stacks, stack =>
                next(entry.apply(stack, context), () => { output.push(stack); })));
            }
          });
        });
      })), () => output);
    };
  }

  function rules(report: (id: string, error: unknown) => void): DropRule[] {
    const compiled: DropRule[] = [];

    for (const [id, data] of definitions.modifiers) {
      author = id.split(':')[0];

      try {
        const target = record(data.target);
        const source = target.source;
        const gear = source === 'entity_equipment';

        fields(data, gear ? ['id', 'target', 'priority', 'conditions', 'table'] : ['id', 'target', 'priority', 'conditions', 'pools', 'modify_drops']);

        if (!hasOwnKey(lootModifierTargets, source)) { invalid(`unsupported loot source '${source}'`); }

        if (source === 'block_break' && data.modify_drops !== undefined) {
          invalid('block_break supports bonus pools only. Bedrock does not expose the dropped stacks');
        }

        const field = lootModifierTargets[source];

        fields(target, gear ? ['source', 'entity', 'slot', 'item'] : ['source', field]);

        const changes = list(data.modify_drops).map((entry) => {
          const change = record(entry);
          const match = record(change.match);

          fields(change, ['match', 'conditions', 'functions']);
          fields(match, ['item']);

          return { item: identifier(match.item), matches: conditions(change.conditions), apply: functions(requiredList(change.functions)) };
        });

        function guarded<T>(run: () => Result<T>, fallback: T): Result<T> {
          const recover = (error: unknown): T => {
            report(id, error);

            return fallback;
          };

          try {
            const result = run();

            return result instanceof Promise ? result.catch(recover) : result;
          } catch (error) { return recover(error); }
        }

        const equip = gear ? equipment(target, data.table) : undefined;
        const matches = conditions(data.conditions);
        const roll = pools(data.pools);
        const canModify = (type: string): boolean => changes.some(change => change.item === type);

        compiled.push({ id, source, target: lootTarget(field, target[field]), priority: integer(data.priority ?? 0, -0x7fffffff, 0x7fffffff),
          equip: equip && ((entity): void => { guarded(() => equip(entity), undefined); }),
          matches: (context, random) => guarded(() => matches(context, random), false),
          roll: context => guarded(() => roll(context), []),
          canModify,
          modify(stack, context) {
            if (!canModify(stack.item.typeId)) { return; }

            const draft = { ...stack, item: stack.item.clone() };

            return guarded(() => next(each(changes, (change) => {
              if (draft.item.typeId === change.item) { return next(change.matches(context), ok => ok ? change.apply(draft, context) : undefined); }
            }), () => { Object.assign(stack, draft); }), undefined);
          } });
      } catch (error) { report(id, error); }
    }

    return compiled.sort(compareRules);
  }

  function finish(item: ItemStack, key: string, context: LootContext): Result<Stack[]> {
    let apply = prepared.get(key);

    if (!apply) {
      const step = steps.get(key);

      if (!step) { return invalid(`missing native loot step '${key}'`); }

      const matches = within(key, () => conditions(step.conditions));
      const entryMatches = within(key, () => conditions(step.entryConditions));
      const gate = typeof step.gate === 'string' ? step.gate : undefined;
      const generate = step.pools ? within(key, () => pools(step.pools)) : undefined;
      const modify = within(key, () => functions(step.functions));

      apply = (item, context): Result<Stack[]> => {
        let allowed: Result<boolean>;

        if (gate) {
          let memo = gates.get(context);

          if (!memo) { memo = new Map(); gates.set(context, memo); }

          if (!memo.has(gate)) { memo.set(gate, matches(context)); }

          allowed = memo.get(gate)!;
        } else { allowed = matches(context); }

        return next(allowed, enabled => enabled
          ? next(entryMatches(context), (eligible) => {
              if (!eligible) { return []; }

              if (generate) {
                const results: Stack[] = [];

                return next(each(Array.from({ length: item.amount }), () => next(generate(context), (stacks) => { results.push(...stacks); })), () => results);
              }

              const result = { item: unmark(item), amount: item.amount, changed: true };

              return next(modify(result, context), () => [result]);
            })
          : []);
      };

      prepared.set(key, apply);
    }

    return apply(item, context);
  }

  function roll(id: string, context: LootContext): Result<ItemStack[]> {
    return next(table(id)(context), stacks => stacks.flatMap(materialize));
  }

  return {
    rules,
    roll(id, context): ItemStack[] {
      const snapshot = forkContext(context);

      synchronousRolls.add(snapshot);
      const result = roll(id, snapshot);

      if (result instanceof Promise) { throw new Error('Cross-addon loot requires rollAsync'); }

      return result;
    },
    async rollAsync(id, context): Promise<ItemStack[]> { return roll(id, forkContext(context)); },
    finish: (item, key, context) => next(finish(item, key, context), stacks => stacks.flatMap(materialize)),
  };
}

export function compareRules(a: DropRule, b: DropRule): number {
  return b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function applyDropRules(item: ItemStack, rules: readonly DropRule[], context: LootContext): Result<ItemStack[] | undefined> {
  const stack: Stack = { item: item.clone(), amount: item.amount, changed: false };

  return next(each(rules, rule => rule.modify(stack, context)), () => stack.changed ? materialize(stack) : undefined);
}

/** The coordinator spawning bonuses and the owner finishing a native item must agree on this event's eligibility. */
export function matchEntityRules(rules: readonly DropRule[], context: LootContext, eventId: string): Result<DropRule[]> {
  const matched: DropRule[] = [];

  return next(each(rules, (rule) => {
    let seed = 2166136261;
    const key = eventId + '/' + rule.id;

    for (let i = 0; i < key.length; i++) { seed = Math.imul(seed ^ key.charCodeAt(i), 16777619); }

    return next(rule.matches(context, (): number => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;

      return seed / 0x100000000;
    }), (ok) => { if (ok) { matched.push(rule); } });
  }), () => matched);
}
