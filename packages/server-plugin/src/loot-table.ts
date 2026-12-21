import { createHash } from 'node:crypto';
import type { FileArtifact } from '@bedrock-core/builder';
import type { LootFunction, LootTableEntry } from '@bedrock-core/bedrock-types';
import type { NativeLootPlan, NativeLootStep } from '@bedrock-core/server-runtime/loot/contract';
import type { LootSupport } from './support.ts';

export type LootJson = Extract<FileArtifact, { kind: 'json' }>['value'];
export type LootObject = Extract<LootJson, Record<string, unknown>>;
type Node = LootObject;
interface Fragment { path: string; id: string; document: Node; steps?: NativeLootStep[] }

export function object(value: LootJson | undefined): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nodes(value: LootJson | readonly (LootJson | undefined)[] | undefined): Node[] {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new TypeError('Expected an array of loot nodes');
  }

  const children: (LootJson | undefined)[] = value;

  if (!children.every(object)) {
    throw new TypeError('Expected an array of loot objects');
  }

  return children;
}

const local = (id: unknown): boolean => typeof id === 'string' && id.includes(':') && !id.startsWith('minecraft:');
const nativeName = (id: LootJson | undefined): string | undefined => typeof id === 'string' ? id.replace(/^minecraft:/, '') : undefined;
const customCondition = (node: Node): boolean => local(node.condition);
const customFunction = (node: Node): boolean => local(node.function) || nodes(node.conditions).some(customCondition);
const namedRef = (entry: Node): boolean => nativeName(entry.type) === 'loot_table' && local(entry.name);
const alternatives = (entry: Node): boolean => nativeName(entry.type) === 'alternatives';
const composite = (entry: Node): boolean => entry.type === 'core:alternatives' || entry.type === 'core:group';

/** An explicitly versioned native table can opt into Bedrock's alternatives format. */
export function usesNativeAlternatives(document: Node): boolean {
  const version = typeof document.format_version === 'string' && /^(\d+)\.(\d+)\.\d+$/.exec(document.format_version);

  return Boolean(version && (Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 27)));
}

/** Bedrock reads bare condition IDs in native tables, including function-level gates. */
export function nativeLootConditions(node: Node): Node {
  let result = node;

  for (const field of ['pools', 'entries', 'children', 'functions', 'conditions']) {
    const children = node[field];

    if (!Array.isArray(children)) {
      continue;
    }

    const mapped = children.map((child) => {
      if (!object(child)) {
        return child;
      }

      if (field !== 'conditions') {
        return nativeLootConditions(child);
      }

      return typeof child.condition === 'string' && child.condition.startsWith('minecraft:')
        ? { ...child, condition: child.condition.slice('minecraft:'.length) }
        : child;
    });

    if (mapped.some((child, index) => child !== children[index])) {
      result = { ...result, [field]: mapped };
    }
  }

  return result;
}

export function hasLootExtensions(value: LootJson | undefined, scriptedAlternatives = false): boolean {
  if (Array.isArray(value)) {
    return value.some(child => hasLootExtensions(child, scriptedAlternatives));
  }

  return object(value) && (local(value.condition) || local(value.function) || namedRef(value) || composite(value)
    || (scriptedAlternatives && alternatives(value)) || Object.values(value).some(child => hasLootExtensions(child, scriptedAlternatives)));
}

export function checkComponent(target: unknown, id: unknown, label: string, support: LootSupport): void {
  if (typeof target !== 'string' || !Object.hasOwn(support.componentTargets, target)) {
    throw new Error(`${label}: expected component target this, attacker, block, tool or item.`);
  }

  if (!support.lootId(id)) {
    throw new Error(`${label}: expected a namespaced component ID.`);
  }

  const kind = support.componentTargets[target];
  const native = id.startsWith('minecraft:');

  if ((kind === 'entity' && !native) || (native && support.hasNativeComponent?.(kind, id) === false)) {
    throw new Error(`${label}: the Script API does not expose ${kind} component '${id}'.`);
  }
}

const needsToolStack = (node: Node): boolean => nativeName(node.condition) === 'match_tool'
  && (node.count !== undefined || node.durability !== undefined || node.enchantments !== undefined);

function hasToolStackCheck(value: LootJson | undefined): boolean {
  if (Array.isArray(value)) {
    return value.some(hasToolStackCheck);
  }

  return object(value) && (needsToolStack(value) || Object.values(value).some(hasToolStackCheck));
}

function checkScriptNode(node: Node, kind: 'condition' | 'function', support: LootSupport, label: string): void {
  if (node[kind] === 'core:ref' && !support.lootId(node.name)) {
    throw new Error(`${label}: core:ref ${kind} requires a namespaced 'name'.`);
  }

  if (local(node[kind])) {
    return;
  }

  const id = String(nativeName(node[kind]));
  const handlers = kind === 'condition' ? support.conditions : support.functions;

  if (!Object.hasOwn(handlers, id)) {
    if (kind === 'condition' && Object.hasOwn(support.entityConditions, id)) {
      throw new Error(`${label}: '${id}' requires the original mob. Use an entity modifier or a native loot table.`);
    }

    const reason = kind === 'condition'
      ? 'needs the original Bedrock roll. Put it on the native pool or entry.'
      : 'requires the original Bedrock roll. Place it before the first @bedrock-core function in a native table.';

    throw new Error(`${label}: native ${kind} '${node[kind]}' ${reason}`);
  }

  for (const field of Object.keys(handlers[id])) {
    if (!Object.hasOwn(node, field)) {
      throw new Error(`${label}: scripted ${kind} '${id}' requires '${field}'`);
    }
  }

  if (kind === 'condition' && (id === 'random_chance' || id === 'random_chance_with_looting')) {
    if (typeof node.chance !== 'number' || !(node.chance >= 0 && node.chance <= 1)) {
      throw new Error(`${label}: ${id} requires 'chance' between 0 and 1.`);
    }

    if (id === 'random_chance_with_looting' && !Number.isFinite(node.looting_multiplier)) {
      throw new Error(`${label}: ${id} requires a finite 'looting_multiplier'.`);
    }
  }
}

export function checkScriptConditions(values: LootJson | (LootJson | undefined)[] | undefined, label: string, support: LootSupport, onItem = false): void {
  for (const condition of nodes(values)) {
    checkScriptNode(condition, 'condition', support, label);

    if (condition.condition === 'core:has_component') {
      checkComponent(condition.target, condition.component, label, support);

      if (Object.keys(condition).some(key => !['condition', 'target', 'component'].includes(key))) {
        throw new Error(`${label}: core:has_component accepts target and component.`);
      }

      if (condition.target === 'item' && !onItem) {
        throw new Error(`${label}: component target 'item' requires an item function.`);
      }
    } else if (condition.condition === 'core:entity_component_value' || condition.condition === 'core:entity_property' || condition.condition === 'core:entity_name') {
      if (condition.target !== 'this' && condition.target !== 'attacker') {
        throw new Error(`${label}: this entity comparison requires target 'this' or 'attacker'.`);
      }

      if (condition.condition === 'core:entity_component_value' && (typeof condition.component !== 'string'
        || !Object.hasOwn(support.entityValueComponents, condition.component) || !Number.isFinite(condition.value))) {
        throw new Error(`${label}: expected a supported scalar entity component and numeric value.`);
      }

      if (condition.condition === 'core:entity_property' && (!support.lootId(condition.property)
        || !(typeof condition.value === 'boolean' || typeof condition.value === 'string' || Number.isFinite(condition.value)))) {
        throw new Error(`${label}: expected a namespaced entity property and a scalar value.`);
      }

      if (condition.condition === 'core:entity_name' && typeof condition.name !== 'string') {
        throw new Error(`${label}: expected an entity name.`);
      }

      const payload = condition.condition === 'core:entity_name'
        ? ['name']
        : [condition.condition === 'core:entity_property' ? 'property' : 'component', 'value'];

      if (Object.keys(condition).some(key => !['condition', 'target', ...payload].includes(key))) {
        throw new Error(`${label}: unsupported field in ${condition.condition}.`);
      }
    } else if (condition.condition === 'core:all_of' || condition.condition === 'core:any_of') {
      checkScriptConditions(condition.terms, label, support, onItem);
    } else if (condition.condition === 'core:not') {
      checkScriptConditions([condition.term], label, support, onItem);
    }
  }
}

export function checkScriptFunctions(values: LootJson | undefined, label: string, support: LootSupport): void {
  for (const fn of nodes(values)) {
    checkScriptNode(fn, 'function', support, label);
    checkScriptConditions(fn.conditions, label, support, true);

    if (fn.function === 'core:filtered') {
      for (const branch of [fn.on_pass, fn.on_fail]) {
        checkScriptFunctions(branch === undefined || Array.isArray(branch) ? branch : [branch], label, support);
      }
    }
  }
}

function nativeFragment(owner: string, document: Node): Fragment {
  const hash = createHash('sha256').update(JSON.stringify(document)).digest('hex').slice(0, 24);

  return { id: owner + ':__generated/' + hash, path: owner + '/__generated/' + hash, document };
}

export function scriptEntries(entries: Node[], owner: string, label: string, fragments: Fragment[], support: LootSupport, scriptedFunction = customFunction): Node[] {
  return entries.map((entry) => {
    const type = alternatives(entry) ? 'core:alternatives' : nativeName(entry.type);

    checkScriptConditions(entry.conditions, label, support);

    if (type === 'core:alternatives' || type === 'core:group') {
      if (!Object.hasOwn(support.compositeEntries, type)) {
        throw new Error(`${label}: this server-runtime does not support ${entry.type}.`);
      }

      if (!Array.isArray(entry.children) || Object.keys(entry).some(key => !['type', 'conditions', 'children'].includes(key))) {
        throw new Error(`${label}: ${entry.type} accepts children and optional conditions.`);
      }

      return { ...entry, type, children: scriptEntries(nodes(entry.children), owner, label, fragments, support, scriptedFunction) };
    }

    if (entry.pools || (type === 'loot_table' && !namedRef(entry) && !support.nativeLootTablePath?.(entry.name))) {
      throw new Error(`${label}: reference a named table or a supported native loot_tables/*.json path from a scripted pool.`);
    }

    if (entry.quality !== undefined) {
      throw new Error(`${label}: script entry eligibility cannot apply native luck or quality.`);
    }

    const functions = nodes(entry.functions);
    const first = functions.findIndex(fn => scriptedFunction(fn) || nodes(fn.conditions).some((condition) => {
      const id = String(nativeName(condition.condition));

      return Object.hasOwn(support.conditions, id) && !Object.hasOwn(support.nativeItemConditions, id);
    }));
    const prefix = first < 0 ? functions : functions.slice(0, first);
    const suffix = first < 0 ? [] : functions.slice(first);

    checkScriptFunctions(suffix, label, support);
    const needsNative = prefix.some(fn => !Object.hasOwn(support.functions, String(nativeName(fn.function)))
      || nodes(fn.conditions).some(condition => !Object.hasOwn(support.conditions, String(nativeName(condition.condition)))));

    if (!needsNative) {
      checkScriptFunctions(prefix, label, support);

      return type === undefined || type === entry.type ? entry : { ...entry, type };
    }

    if (type !== 'item' || prefix.some((fn) => {
      const id = String(nativeName(fn.function));

      return !(Object.hasOwn(support.nativeItemFunctions, id) || Object.hasOwn(support.functions, id))
        || nodes(fn.conditions).some(condition => !Object.hasOwn(support.nativeItemConditions, String(nativeName(condition.condition))));
    })) {
      throw new Error(`${label}: these native functions require the original loot context. Place them in the owner's native table.`);
    }

    for (const fn of prefix) {
      const id = String(nativeName(fn.function));

      for (const field of Object.keys(support.nativeItemFunctions[id] ?? {})) {
        const value = fn[field];

        if (typeof value !== 'string' || value.trim().length === 0) {
          throw new Error(`${label}: '${id}' on a bonus item requires an explicit '${field}' string.`);
        }
      }
    }

    if (typeof entry.name !== 'string') {
      throw new Error('Expected a named item for the native loot fragment.');
    }

    const item = { type: 'item', name: entry.name } satisfies LootTableEntry;
    const fragment = nativeFragment(owner, { pools: [{ rolls: 1, entries: [{ ...item, functions: prefix }] }] });

    fragments.push(fragment);

    return { ...entry, type: 'loot_table', name: fragment.id, functions: suffix };
  });
}

/** Project a single owned table. Only selected items carry work into the delivery event. */
export function projectLootTable(document: Node, id: string, tablePath: string, label: string, fragments: Fragment[], support: LootSupport, toolSnapshot = false): { native: Node; plan: NativeLootPlan } {
  const native = { ...document };
  const scriptedAlternatives = !usesNativeAlternatives(document);

  delete native.id;
  const steps: NativeLootStep[] = [];
  const revision = createHash('sha256').update(JSON.stringify(document)).digest('hex').slice(0, 16);
  const scriptedCondition = (node: Node): boolean => customCondition(node) || (toolSnapshot && needsToolStack(node));
  const scriptedFunction = (node: Node): boolean => local(node.function) || nodes(node.conditions).some(scriptedCondition);

  function mark(entry: Node, prefix: Node[], step: Omit<NativeLootStep, 'key'>): Node {
    const kind = step.pools ? 'roll' : step.conditions || step.entryConditions ? 'gate' : 'item';
    const key = id + '#' + revision + '/' + kind + '/' + steps.length;
    const line = support.lootMarker + key;

    steps.push({ key, ...step });
    // set_lore replaces every line. Retain the mark through conditional and repeated native lore functions.
    const marker = { function: 'set_lore', lore: [line] } satisfies LootFunction;
    const functions = [marker, ...prefix.map(fn =>
      nativeName(fn.function) === 'set_lore' && Array.isArray(fn.lore) ? { ...fn, lore: [line, ...fn.lore] } : fn)];

    return { ...entry, functions };
  }

  function pool(input: Node, index: number): Node {
    const conditions = nodes(input.conditions);
    const gate = conditions.filter(scriptedCondition);
    const nativeConditions = conditions.filter(node => !scriptedCondition(node));
    const entries = nodes(input.entries);
    const selection = entries.some(entry => composite(entry) || (alternatives(entry)
      && (scriptedAlternatives || gate.length > 0 || hasLootExtensions(entry) || (toolSnapshot && hasToolStackCheck(entry)))))
    || (entries.length > 1 && entries.some(entry => nodes(entry.conditions).some(scriptedCondition)));

    if (selection) {
      if (input.tiers || input.bonus_rolls || entries.some(entry => entry.quality)) {
        throw new Error(`${label} pool ${index}: script entry eligibility and native luck or tiers cannot share a weighted selection.`);
      }

      const choices = scriptEntries(entries, id.split(':')[0], label, fragments, support, scriptedFunction);

      checkScriptConditions(gate, label, support);

      return { rolls: 1, conditions: nativeConditions, entries: [mark({ type: 'item', name: 'minecraft:paper' }, [], {
        pools: [{ rolls: input.rolls ?? 1, conditions: gate, entries: choices }],
      })] };
    }

    const projected = entries.map((entry, entryIndex) => {
      const type = nativeName(entry.type);
      const functions = nodes(entry.functions);
      const first = functions.findIndex(scriptedFunction);
      const entryConditions = nodes(entry.conditions);
      const tests = entryConditions.filter(scriptedCondition);
      const scripted = first < 0 ? [] : functions.slice(first);
      const ref = namedRef(entry);

      if (type === 'empty' || (!ref && !gate.length && !tests.length && !scripted.length && !hasLootExtensions(entry.pools, scriptedAlternatives))) {
        return entry;
      }

      if (type !== 'item' && !ref) {
        throw new Error(`${label} pool ${index} entry ${entryIndex}: attach the extension to an item in the referenced native table, or use a namespaced table reference.`);
      }

      checkScriptConditions([...gate, ...tests], label, support);
      checkScriptFunctions(ref ? functions : scripted, label, support);
      const step: Omit<NativeLootStep, 'key'> = {};

      if (gate.length) {
        step.gate = id + '#' + index;
        step.conditions = gate;
      }

      if (tests.length) {
        step.entryConditions = tests;
      }

      if (ref) {
        step.pools = [{ rolls: 1, entries: [{ type: 'loot_table', name: entry.name, functions }] }];
      } else if (scripted.length) {
        step.functions = scripted;
      }

      const output = { ...entry, conditions: entryConditions.filter(node => !scriptedCondition(node)) };

      return mark(ref ? { ...output, type: 'item', name: 'minecraft:paper' } : output, ref ? [] : first < 0 ? functions : functions.slice(0, first), step);
    });

    return { ...input, ...(conditions.length ? { conditions: nativeConditions } : {}), ...(Array.isArray(input.entries) ? { entries: projected } : {}) };
  }

  if (Array.isArray(native.pools)) {
    native.pools = native.pools.map((value, i) => object(value) ? pool(value, i) : value);
  }

  if (hasLootExtensions(native, scriptedAlternatives)) {
    throw new Error(`${label}: a script node occurs outside a supported pool, entry or function.`);
  }

  return { native, plan: { id, path: tablePath, steps } satisfies NativeLootPlan };
}

interface OwnedTable { document: Node; record: NativeLootPlan; label: string; id: string }

function tableReferences(node: Node, visit: (path: string) => string | undefined): Node {
  let result = node;

  if (nativeName(node.type) === 'loot_table' && typeof node.name === 'string' && !local(node.name)) {
    const replacement = visit(node.name.replace(/^loot_tables\//, '').replace(/\.json$/, ''));

    if (replacement) {
      result = { ...result, name: replacement };
    }
  }

  for (const field of ['pools', 'entries', 'children']) {
    const children = node[field];

    if (Array.isArray(children)) {
      const mapped = children.map(child => object(child) ? tableReferences(child, visit) : child);

      if (mapped.some((child, index) => child !== children[index])) {
        result = { ...result, [field]: mapped };
      }
    }
  }

  return result;
}

/** Record native inclusions so a consumer can check whether an equipped item would require script delivery. */
export function includedLootPaths(document: Node): string[] {
  const paths = new Set<string>();

  tableReferences(document, (path) => {
    paths.add(path);

    return undefined;
  });

  return [...paths];
}

/** Explicit rolls carry the original tool through native paths owned by this pack. */
export function prepareExplicitToolTables(tables: Map<string, OwnedTable>, owner: string, fragments: Fragment[], support: LootSupport): void {
  const needed = new Set([...tables].filter(([, table]) => hasToolStackCheck(table.document)).map(([path]) => path));

  if (needed.size === 0) {
    return;
  }

  const parents = new Map<string, string[]>();

  for (const [path, { document }] of tables) {
    tableReferences(document, (child) => {
      const refs = parents.get(child) ?? [];

      refs.push(path);
      parents.set(child, refs);

      return undefined;
    });
  }

  for (const child of needed) {
    for (const parent of parents.get(child) ?? []) {
      needed.add(parent);
    }
  }

  for (const path of needed) {
    const { document, record, label } = tables.get(path)!;
    const explicit = tableReferences(document, child => needed.has(child) ? tables.get(child)?.id : undefined);
    const fragment = nativeFragment(owner, { explicitToolTable: explicit });
    const nested: Fragment[] = [];

    try {
      const { native, plan } = projectLootTable(explicit, fragment.id, fragment.path, label, nested, support, true);

      fragments.push(...nested, { ...fragment, document: native, steps: plan.steps });
      record.toolPath = fragment.path;
    } catch (error) {
      record.toolError = error instanceof Error ? error.message : String(error);
    }
  }
}
