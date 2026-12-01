import type { Dimension, Vector3 } from '@minecraft/server';
import type { LootContext } from './data';

/** Local loot evaluates immediately. A handler owned by another addon suspends the same roll. */
export type Result<T> = T | Promise<T>;

interface RollSite { dimension: Dimension; location: Vector3 }
const sites = new WeakMap<LootContext, RollSite>();

export const synchronousRolls = new WeakSet<LootContext>();
export const siteOf = (context: LootContext): RollSite | undefined => sites.get(context);

export function at(context: LootContext, dimension: Dimension, location: Vector3): LootContext {
  sites.set(context, { dimension, location });

  return context;
}

export function forkContext(context: LootContext): LootContext {
  const copy = { ...context };
  const site = sites.get(context);

  if (site) { sites.set(copy, site); }

  if (synchronousRolls.has(context)) { synchronousRolls.add(copy); }

  return copy;
}

export function next<T, U>(result: Result<T>, apply: (value: T) => Result<U>): Result<U> {
  return result instanceof Promise ? result.then(apply) : apply(result);
}

export function each<T>(values: readonly T[], apply: (value: T) => Result<void>): Result<void> {
  let index = 0;

  function resume(): Result<void> {
    while (index < values.length) {
      const result = apply(values[index++]);

      if (result instanceof Promise) { return result.then(resume); }
    }
  }

  return resume();
}

export function every<T>(values: readonly T[], check: (value: T) => Result<boolean>, any = false): Result<boolean> {
  let index = 0;

  function resume(): Result<boolean> {
    while (index < values.length) {
      const result = check(values[index++]);

      if (result instanceof Promise) { return result.then(value => value === any ? any : resume()); }

      if (result === any) { return any; }
    }

    return !any;
  }

  return resume();
}
