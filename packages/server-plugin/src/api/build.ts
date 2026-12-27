import path from 'node:path';
import type { BuildHooks, FinalizeHook, PluginContext, RolldownHook } from '@bedrock-core/builder';
import type { ApiModule } from './contracts.ts';
import { apiImports, hasBindings, projectApis } from './modules.ts';
import { emitApiPackage } from './package.ts';
import { apiShapeSource, clientSource } from './source.ts';

const runtime = '@bedrock-core/server-runtime/api';
const bind = 'defineApiModule' satisfies keyof typeof import('@bedrock-core/server-runtime/api');
const importPrefix = '\0bedrock-core:server-api:';

function providerSource(modules: readonly ApiModule[]): string {
  const lines = [`import { ${bind} } from ${JSON.stringify(runtime)};`];

  for (const [index, module] of modules.entries()) {
    const shape = apiShapeSource(module.shape, file => file, `value${index}_`);

    lines.push(...shape.imports, `import * as implementation${index} from ${JSON.stringify(module.source)};`,
      `${bind}(${JSON.stringify(module.moduleName)}, ${shape.shape}, implementation${index});`);
  }

  return lines.join('\n');
}

type ApiHooks = {
  finalize: FinalizeHook[];
  rolldown: RolldownHook[];
  outputDirectory?: BuildHooks['outputDirectory'];
};

export async function apiHooks(api: PluginContext, outputDirectory: string): Promise<ApiHooks> {
  const finalize: ApiHooks['finalize'] = [];
  const rolldown: ApiHooks['rolldown'] = [];
  let output: BuildHooks['outputDirectory'];
  const provided = await projectApis(api);
  const projectName = provided?.project.metadata.name;

  if (provided) {
    const { project, modules } = provided;
    const owners = new Map<string, ApiModule[]>();

    for (const module of modules) {
      if (!hasBindings(module.shape) && !Object.values(module.shape.members).some(member => member.kind === 'object')) {
        continue;
      }

      const entries = owners.get(module.uuid) ?? [];

      entries.push(module);
      owners.set(module.uuid, entries);
    }

    finalize.push({ when: pack => owners.has(pack.uuid), handler({ pack, emit }) {
      const entries = owners.get(pack.uuid)!;

      emit({
        kind: 'module', pack: pack.id, id: `virtual:server/api/${pack.id}`,
        beforeEntry: true, code: providerSource(entries),
      });
    } });

    const manifests = api.selectedPacks.map(pack => pack.manifest);
    const key = [manifests, modules.map(({ inputs: _, ...module }) => module)];

    output = { directory: outputDirectory, produce: ({ reuse }): ReturnType<typeof emitApiPackage> =>
      reuse(key, watchFile => emitApiPackage(api, project.root, modules, watchFile)) };
  }

  const resolveApi = apiImports(api);

  // One hook per pack, so an import of this package knows which pack is asking.
  for (const pack of api.selectedPacks) {
    for (const target of ['runtime', 'build-time'] as const) {
      const clients = new Map<string, ApiModule>();

      rolldown.push({
        filter: { target },
        when: candidate => candidate.id === pack.id,
        plugin: {
          name: 'bedrock-core:server-api',
          async resolveId(source) {
            if (source.startsWith('.') || source.startsWith('#') || source.includes(':') || path.isAbsolute(source)
              || source.startsWith('@minecraft/')) {
              return null;
            }

            if (source.startsWith('@bedrock-core/server-runtime/') || source === '@bedrock-core/server-runtime') { return null; }

            const own = typeof projectName === 'string' && (source === projectName || source.startsWith(projectName + '/'));
            let entry: ApiModule | string | undefined;

            if (own) {
              // A sibling pack's script runs apart from this one, so at runtime its bindings need a client.
              // Everything else from this package is bundled from source.
              entry = target === 'runtime'
                ? provided?.modules.find(module => module.moduleName === source && module.uuid !== pack.uuid && hasBindings(module.shape))
                : undefined;
            } else {
              entry = (await resolveApi(source))?.load(target === 'build-time');
            }

            if (entry === undefined) {
              return null;
            }

            if (typeof entry === 'string') {
              return entry;
            }

            if (!Object.keys(entry.shape.members).length) {
              this.error('Public API ' + source + ' has no executable bindings. Use an import type.');
            }

            const id = importPrefix + source;

            clients.set(id, entry);

            return id;
          },
          load(id) {
            const module = clients.get(id);

            return module ? { code: clientSource(module, file => file), moduleType: 'js' } : null;
          },
        },
      });
    }
  }

  return { finalize, rolldown, outputDirectory: output };
}
