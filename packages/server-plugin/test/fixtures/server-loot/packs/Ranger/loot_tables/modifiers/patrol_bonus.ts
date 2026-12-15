export default {
  id: 'ranger:patrol_bonus',
  target: { source: 'entity_death', entity: 'minecraft:zombie' },
  conditions: [{ condition: 'core:ref', name: 'ranger:on_patrol' }],
  pools: [{ rolls: 1, entries: [{ type: 'item', name: 'minecraft:emerald' }] }],
};
