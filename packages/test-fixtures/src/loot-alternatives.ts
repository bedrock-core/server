import type { LootCondition, LootEntry, LootTable } from '@bedrock-core/server-plugin/loot';

export const directory = 'core_fixture/alternatives/';
// Opt in only on a server that accepts the native format and its required world experiments.
export const comparisonTarget: { nativeFormat?: string } = {};

type Entry = LootEntry | { type: 'alternatives' | 'core:alternatives'; children: Entry[]; conditions?: LootCondition[] };
type Table = { name: string; document: LootTable };

const item = (name: string, extra: Partial<LootEntry> = {}): LootEntry => ({ type: 'item', name: 'minecraft:' + name, ...extra });
const chance = (value: number): LootCondition[] => [{ condition: 'random_chance', chance: value }];
const table = (entries: Entry[], rolls = 1): LootTable => ({ pools: [{ rolls, entries }] });

/** The control lists the winning entries explicitly, independently of the branch evaluator. */
export function comparisonTables({ nativeFormat }: typeof comparisonTarget = comparisonTarget): Table[] {
  const tables: Table[] = [{ name: 'empty', document: { pools: [] } }];
  const fallback = item('emerald');
  const miss = item('diamond', { conditions: chance(0) });
  const winner = item('diamond', { conditions: chance(1), functions: [{ function: 'set_count', count: 2 }] });
  const empty: LootEntry = { type: 'empty' };
  const enchanted = item('iron_sword', { functions: [
    { function: 'specific_enchants', enchants: [{ id: 'sharpness', level: 2 }] },
    { function: 'set_name', name: 'Prize' },
    { function: 'set_lore', lore: ['First', 'Second'] },
  ] });

  function pair(name: string, control: Entry[], choices: (native: boolean) => Entry[], rolls = 1): void {
    tables.push({ name: 'control_' + name, document: table(control, rolls) });
    tables.push({ name: 'script_' + name, document: table(choices(false), rolls) });

    if (nativeFormat) {
      tables.push({ name: 'native_' + name, document: { format_version: nativeFormat, ...table(choices(true), rolls) } });
    }
  }

  const first = (children: Entry[], conditions?: LootCondition[]): Entry => ({
    type: 'alternatives', children, ...(conditions && { conditions }),
  });

  pair('ordered', [winner], () => [first([winner, fallback])]);
  pair('fallback', [fallback], () => [first([miss, fallback])]);
  pair('exhausted', [empty], () => [first([miss, item('coal', { conditions: chance(0) })])]);
  pair('parent_gate', [empty], () => [first([winner], chance(0))]);
  pair('empty_winner', [empty], () => [first([{ ...empty, conditions: chance(1) }, fallback])]);
  pair('empty_table', [empty], native => [first([{
    type: 'loot_table', conditions: chance(1),
    name: native ? 'loot_tables/' + directory + 'empty.json' : 'core_fixture:' + directory + 'empty',
  }, fallback])]);
  pair('nested', [item('gold_ingot')], () => [first([first([miss, item('gold_ingot')], chance(1)), fallback])]);
  pair('nested_fallback', [fallback], () => [first([first([miss], chance(1)), fallback])]);
  pair('repeated', [winner], () => [first([winner, fallback])], 4);
  pair('metadata', [enchanted], () => [first([miss, enchanted])]);
  const heavy = item('diamond', { weight: 3, conditions: chance(1) });
  const coal = item('coal', { weight: 1 });

  pair('weighted', [heavy, coal], () => [first([heavy, fallback]), coal]);

  // The chosen branch combines a native enchantment with scripted name and lore functions.
  tables.push({ name: 'script_custom', document: table([{ type: 'core:alternatives', children: [
    item('iron_sword', {
      conditions: [{ condition: 'core:entity_has_tag', tag: 'winner' }],
      functions: [
        { function: 'specific_enchants', enchants: [{ id: 'sharpness', level: 2 }] },
        { function: 'core:copy_name', source: 'this' },
        { function: 'set_lore', lore: ['First', 'Second'] },
      ],
    }),
    fallback,
  ] }]) });

  return tables;
}
