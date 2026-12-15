export default {
  pack: { name: 'Trailside Ranger Lodge', description: 'Trail supplies and ranger notices' },
  counter: {
    title: 'Trail supplies',
    sale: '{{player}} bought {{item}}.',
    kits_one: '{{count}} trail kit',
    kits_other: '{{count}} trail kits',
    notice: '$t(counter.title) ? ask a ranger for help.',
  },
} as const;
