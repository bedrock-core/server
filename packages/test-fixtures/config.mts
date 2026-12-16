import { join } from 'node:path';
import { defineConfig } from '@bedrock-core/builder';
import { generator } from '@bedrock-core/builder-generator';
import { server } from '@bedrock-core/server-plugin';
import { i18n } from '@bedrock-core/i18n/builder';

const development = process.env.APPDATA && join(process.env.APPDATA, 'Minecraft Bedrock/Users/Shared/games/com.mojang');

function fixtures(watch: boolean, test = false) {
  function output(id: string, name: string) {
    if (!watch || !development) { return join('build', test ? 'test' : 'local', id); }

    return join(development, id.endsWith('_bp') ? 'development_behavior_packs' : 'development_resource_packs', name);
  }

  return {
    plugins: [
      ...(test ? [generator()] : []),
      server(),
      i18n(),
    ],
    packs: {
      core_bp: {
        input: 'packs/core/BP', output: output('core_bp', 'core-server-fixture_bp'),
        manifest: test ? 'manifest.test.json' : 'manifest.json',
      },
      core_rp: { input: 'packs/core/RP', output: output('core_rp', 'core-server-fixture_rp') },
      peer_bp: { input: 'packs/peer/BP', output: output('peer_bp', 'core-server-fixture-peer_bp') },
      peer_rp: { input: 'packs/peer/RP', output: output('peer_rp', 'core-server-fixture-peer_rp') },
    },
  };
}

function suite(name: string, first: string) {
  const prefix = name.replaceAll('-', '_');

  return {
    packs: Object.fromEntries([first, 'a', 'b', 'c'].map(id => [
      prefix + '_' + id, { input: join('packs', name, id), output: join('build', name, id) },
    ])),
  };
}

defineConfig({
  profiles: {
    default: fixtures(true),
    build: fixtures(false),
    test: fixtures(true, true),
    'build-test': fixtures(false, true),
    'capability-runtime': suite('capability-runtime', 'controller'),
    'capability-spikes': suite('capability-spikes', 'controller'),
    watchdog: suite('watchdog', 'observer'),
  },
});
