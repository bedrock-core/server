import server from '@bedrock-core/server-plugin';

export default {
  profiles: {
    default: {
      packs: { behaviorPack: { input: 'packs/BP', output: 'dist/behaviorPack' } },
      plugins: [server()],
    },
  },
};
