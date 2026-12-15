import type { BoundI18n, TranslationResolver } from './createI18n';
import type { I18nBundle } from './bundle';
import { resolveDisplay, type DisplayText } from './display';
import { interpolate } from './interpolate';
import type { Interp } from './types';

/** The overloaded verbs, widened to the loose shape this file calls them through. */
type LooseVerb = (selector: unknown, args?: Readonly<Record<string, Interp>>) => string;

/** Resolve messages through the supplied lookup, using the bound locale as the fallback for t(). */
export function overlay<R>(
  bound: BoundI18n<R>,
  lookup: TranslationResolver | null | undefined,
  bundle: I18nBundle,
): BoundI18n<R> {
  if (!lookup) { return bound; }

  const prefix = `${bundle.namespace}.`;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- widening the overloaded verbs to their loose implementation shape
  const { key: keyOf, t: tOf } = bound as unknown as { key: LooseVerb; t: LooseVerb };

  const t = (selector: unknown, args?: Readonly<Record<string, Interp>>): string => {
    const realKey = keyOf(selector, args);
    const value = lookup(realKey);

    if (value === undefined) { return tOf(selector, args); }

    if (args === undefined) { return value; }

    const path = realKey.startsWith(prefix) ? realKey.slice(prefix.length) : realKey;
    const order = bundle.args[path];

    return interpolate(value, order === undefined ? args : order.map(name => args[name]));
  };

  const display = (value: DisplayText): string => resolveDisplay(lookup, value);

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- restoring the typed surface over the localized t
  return { ...bound, t, resolve: lookup, display } as BoundI18n<R>;
}
