import { world, type Entity } from '@minecraft/server';
import { isRecord } from '../guards';
import { someLootNode, type LootActor, type PublishedLoot } from './data';

export function lootActor(value: unknown): LootActor {
  if (value !== 'this' && value !== 'attacker') { throw new TypeError('expected loot actor this or attacker'); }

  return value;
}

/** Snapshot only the scores used by installed loot, while the event still has its original actors. */
export function scoreReader(data: readonly PublishedLoot[]) {
  const objectives = { this: new Set<string>(), attacker: new Set<string>() };

  for (const bundle of data) {
    for (const records of Object.values(bundle)) {
      someLootNode(records, (node) => {
        if (node.condition === 'core:entity_scores' && (node.entity === 'this' || node.entity === 'attacker') && isRecord(node.scores)) {
          for (const name of Object.keys(node.scores)) { objectives[node.entity].add(name); }
        }

        return false;
      });
    }
  }

  return (actor: LootActor, entity: Entity): Record<string, number> | undefined => {
    if (!objectives[actor].size) { return undefined; }

    const identity = entity.scoreboardIdentity;

    if (!identity) { return undefined; }

    const scores: Record<string, number> = Object.create(null);

    for (const name of objectives[actor]) {
      const score = world.scoreboard.getObjective(name)?.getScore(identity);

      if (score !== undefined) { scores[name] = score; }
    }

    return scores;
  };
}
