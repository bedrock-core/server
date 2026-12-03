import { fields, record } from './data';

export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`expected an integer from ${min} to ${max}`);
  }

  return value;
}

export function probability(value: unknown): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) { throw new TypeError('chance must be between 0 and 1'); }

  return value;
}

export function integerBounds(value: unknown, lower: number, upper: number): { min: number; max: number } {
  if (typeof value === 'number') {
    const exact = integer(value, lower, upper);

    return { min: exact, max: exact };
  }

  const bounds = record(value);

  fields(bounds, ['min', 'max']);
  const min = bounds.min === undefined ? lower : integer(bounds.min, lower, upper);
  const max = bounds.max === undefined ? upper : integer(bounds.max, min, upper);

  return { min, max };
}

/** Counts are split into physical stacks only after the scripted function chain finishes. */
export const maxLootCount = 255;

export function bonusFormula(formula: unknown, parameters: unknown): (count: number, level: number) => number {
  const params = parameters === undefined ? {} : record(parameters);

  switch (formula) {
    case 'minecraft:ore_drops':
      fields(params, []);

      return (count, level) => level === 0 ? count : count * Math.max(1, Math.floor(Math.random() * (level + 2)));

    case 'minecraft:uniform_bonus_count': {
      fields(params, ['bonusMultiplier']);
      const multiplier = integer(params.bonusMultiplier, 0, 0x7fffffff);

      return (count, level) => count + Math.floor(Math.random() * (level * multiplier + 1));
    }

    case 'minecraft:binomial_with_bonus_count': {
      fields(params, ['extra', 'probability']);
      const extra = integer(params.extra, 0, 0x7fffffff);
      const chance = probability(params.probability);

      if (chance === 0) { return count => count; }

      if (chance === 1) { return (count, level) => count + extra + level; }

      const logMiss = Math.log1p(-chance);

      return (count, level) => {
        const trials = level + extra;
        // Skip directly to each success so large trial counts cannot stall the game tick.
        let trial = 0;

        while (count < maxLootCount) {
          trial += 1 + Math.floor(Math.log1p(-Math.random()) / logMiss);

          if (trial > trials) { break; }

          count++;
        }

        return count;
      };
    }

    default: throw new TypeError(`unknown loot bonus formula '${String(formula)}'`);
  }
}
