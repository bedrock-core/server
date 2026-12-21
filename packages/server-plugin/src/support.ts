import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PluginContext } from '@bedrock-core/builder';

const lootEntry = '@bedrock-core/server-runtime/loot';
const contractEntry = '@bedrock-core/server-runtime/loot/contract';

export const lootPublisher = '@bedrock-core/server-runtime/loot/publish';
const enums = new Map([
  ['EntityComponentTypes', 'entity'],
  ['BlockComponentTypes', 'block'],
  ['ItemComponentTypes', 'item'],
]);

type LootContract = typeof import('@bedrock-core/server-runtime/loot/contract');
type Rules = LootContract['lootSupport'];
export type LootSupport = { [Key in keyof Rules]: Record<string, Rules[Key][keyof Rules[Key]]> }
  & Pick<LootContract, 'lootId' | 'lootMarker' | 'lootModifierTargets' | 'someLootNode'>
  & { nativeLootTablePath?: LootContract['nativeLootTablePath']; hasNativeComponent?: (kind: string, id: string) => boolean };

interface LootRuntime {
  issuer: string;
  root: string;
  entry: string;
  contract: LootContract;
  contractSource: string;
}

export async function resolveLootRuntime(api: PluginContext): Promise<LootRuntime | undefined> {
  // The combined Server package can supply the runtime next to the plugin in a nested install.
  const project = join(api.root, 'package.json');

  return await resolveFrom(api, project) ?? await resolveFrom(api, fileURLToPath(import.meta.url));
}

async function resolveFrom(api: PluginContext, issuer: string): Promise<LootRuntime | undefined> {
  const require = createRequire(issuer);
  let entry: string;
  let contractFile: string;

  try {
    entry = await realpath(require.resolve(lootEntry));
    contractFile = require.resolve(contractEntry);
    api.observe([entry, contractFile, require.resolve(lootPublisher), require.resolve('@bedrock-core/server-runtime/loot/support.json')]);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || !['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(String(error.code))) { throw error; }

    return undefined;
  }

  const contractSource = await readFile(contractFile, 'utf8');
  // Load the installed runtime's Node-safe contract through its package export.
  const contract: LootContract = await import(pathToFileURL(contractFile).href);

  return { issuer, root: dirname(entry), entry, contract, contractSource };
}

export async function loadLootSupport(api: PluginContext, runtime: LootRuntime): Promise<{ specification: LootSupport; fingerprint: unknown }> {
  const { lootSupport, lootId, lootMarker, lootModifierTargets, someLootNode, nativeLootTablePath } = runtime.contract;
  const specification: LootSupport = { ...lootSupport, lootId, lootMarker, lootModifierTargets, someLootNode, nativeLootTablePath };
  const require = createRequire(runtime.entry);
  let declaration: string | undefined;

  try {
    declaration = require.resolve('@minecraft/server/index.d.ts', { paths: [api.root, runtime.root] });
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || !['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(String(error.code))) { throw error; }
  }

  const source = declaration && await readFile(declaration, 'utf8');

  if (declaration && source !== undefined) {
    api.observe([declaration]);
    const members = new Map<string, Set<string>>();

    for (const statement of api.javascript.parseSync(declaration, source).program.body) {
      const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;

      if (node?.type !== 'TSEnumDeclaration') { continue; }

      const kind = enums.get(node.id.name);

      if (!kind) { continue; }

      const identifiers = node.body.members.flatMap((member) => {
        const value = member.initializer;

        return value?.type === 'Literal' && typeof value.value === 'string' ? [value.value] : [];
      });

      members.set(kind, new Set(identifiers));
    }

    specification.hasNativeComponent = (kind, id): boolean => members.get(kind)?.has(id) === true;
  }

  return { specification, fingerprint: [runtime.contractSource, runtime.contract.lootSupport, source] };
}
