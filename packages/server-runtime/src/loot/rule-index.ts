import { compareRules, type DropRule } from './compile';

/** Resolve exact IDs and component selectors in the same modifier priority order. */
export class RuleIndex {
  private readonly _exact = new Map<string, DropRule[]>();
  private readonly _components = new Map<string, DropRule[]>();

  get size(): number { return this._exact.size + this._components.size; }

  has(type: string): boolean { return this._exact.has(type) || this._components.size > 0; }

  clear(): void { this._exact.clear(); this._components.clear(); }

  add(rule: DropRule): void {
    const index = typeof rule.target === 'string' ? this._exact : this._components;
    const id = typeof rule.target === 'string' ? rule.target : rule.target.has_component;
    const rules = index.get(id);

    if (rules) { rules.push(rule); } else { index.set(id, [rule]); }
  }

  get(type: string, presence?: Readonly<Record<string, boolean>>): DropRule[] | undefined {
    const exact = this._exact.get(type);

    if (!this._components.size || !presence) { return exact; }

    let matches = exact;
    let merged: DropRule[] | undefined;

    for (const [id, rules] of this._components) {
      if (presence[id] !== true) { continue; }

      if (matches) { (merged ??= [...matches]).push(...rules); } else { matches = rules; }
    }

    return merged ? merged.sort(compareRules) : matches;
  }
}
