export default {
  pack: { name: 'Refugio de guardabosques', description: 'Suministros y avisos de guardabosques' },
  counter: {
    title: 'Suministros de monta?a',
    sale: 'Se vendi? {{item}} a {{player}}.',
    kits_one: '{{count}} equipo de monta?a',
    kits_other: '{{count}} equipos de monta?a',
    notice: '$t(counter.title) ? pide ayuda a un guardabosques.',
  },
} as const;
