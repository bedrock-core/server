import { resolve } from 'node:path';
import type { BuildHooks, BuildPlugin } from '@bedrock-core/builder';
import { apiHooks } from './api/build.ts';
import { compileLoot, lootTransfer, object } from './loot.ts';
import { loadLootSupport, lootPublisher, resolveLootRuntime } from './support.ts';

const registerLoot = 'registerGeneratedPackLoot' satisfies keyof typeof import('@bedrock-core/server-runtime/loot/publish');

export interface ServerPluginOptions {
  /** Client package directory, absolute or relative to the project. Defaults to dist/api. */
  apiOutDir?: string;
}

export function server({ apiOutDir = 'dist/api' }: ServerPluginOptions = {}): BuildPlugin {
  return {
    name: 'server',
    filter: { kind: 'behavior' },
    async configResolved(api): Promise<BuildHooks> {
      const hooks = await apiHooks(api, apiOutDir);

      const runtime = await resolveLootRuntime(api);
      let support: ReturnType<typeof loadLootSupport> | undefined;
      const linked = new Map(api.packs.map(pack => [pack.id, pack.namespace]));

      hooks.finalize.push(async (context) => {
        const { pack } = context;
        const paths = [...context.files(pack.id, 'loot_tables/**/*.json')].sort();

        if (!paths.length) { return; }

        const documents = await Promise.all(paths.map(async (path) => {
          const value = await context.readJson(pack.id, path);

          if (!object(value)) { throw new Error('Pack ' + pack.id + ' ' + path + ': expected a loot document'); }

          return { path, value };
        }));
        const scripted = pack.moduleTypes.includes('script');
        const checked = scripted && pack.namespace && runtime ? await (support ??= loadLootSupport(api, runtime)) : undefined;
        const dependencies = pack.manifest.dependencies;
        const required = new Set(pack.dependencies.flatMap(id => linked.get(id) ?? []));

        if (Array.isArray(dependencies)) {
          for (const entry of dependencies) {
            if (object(entry) && typeof entry.namespace === 'string') { required.add(entry.namespace); }
          }
        }

        const result = await context.reuse([documents, pack.namespace, scripted, [...required].sort(), checked?.fingerprint], () =>
          compileLoot(pack.id, pack.namespace, documents, required, checked?.specification));

        if (!result) { return; }

        for (const entry of result.replacements) {
          context.replaceJson(pack.id, entry.path, entry.value);
        }

        for (const path of result.privateDocuments) {
          context.excludeJson(pack.id, path);
        }

        for (const fragment of result.fragments) {
          if (paths.includes(fragment.path)) { throw new Error('Pack ' + pack.id + ': generated loot table conflicts with ' + fragment.path); }

          context.emit({ kind: 'json', pack: pack.id, path: fragment.path, value: fragment.value });
        }

        context.emit({
          kind: 'module', pack: pack.id, id: `virtual:server/loot/${pack.id}`, beforeEntry: true,
          code: `import { ${registerLoot} } from ${JSON.stringify(lootPublisher)};\n`
            + `${registerLoot}(${JSON.stringify(pack.namespace)}, ${JSON.stringify(result.serialized)});\n`,
        });
      });

      if (runtime) {
        const { lootTransferName: transferName, lootTransferSlots: { size } } = runtime.contract;

        const transform: BuildHooks['transform'] = {
          cache: JSON.stringify(lootTransfer(transferName, size)),
          handler(_code, id, { emit, pack }) {
            if (resolve(id) !== resolve(runtime.entry)) { return null; }

            if (pack.namespace) {
              emit({ kind: 'json', pack: pack.id, path: `entities/${pack.namespace}/${transferName}.json`,
                value: lootTransfer(`${pack.namespace}:${transferName}`, size) });
            }

            return null;
          },
        };

        const resolveId: BuildHooks['resolveId'] = {
          async handler(source) {
            if (source !== '@bedrock-core/server-runtime' && !source.startsWith('@bedrock-core/server-runtime/')) { return null; }

            return await this.resolve(source, runtime.issuer, { skipSelf: true });
          },
        };

        return { ...hooks, resolveId, transform };
      }

      return hooks;
    },
  };
}

export default server;
