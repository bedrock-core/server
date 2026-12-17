import path from 'node:path';
import type { PackInfo, PluginContext } from '@bedrock-core/builder';
import { apiPackageMetadata, hasApiExports, moduleManifestPath, resolveManifest, scriptOutputManifest } from '@bedrock-core/builder/manifest';
import type { JsonObject } from '@bedrock-core/builder/manifest';
import { inspect } from './contracts.ts';
import type { ApiModule, ApiShape } from './contracts.ts';
import { exportedTarget, exportsMap, packageName, readPackage, record } from './package-resolution.ts';
import type { ApiPackage } from './package-resolution.ts';

const manifestExport = (subpath: string): boolean => subpath === './manifest.json' || subpath.endsWith('/manifest.json');
const declarationFile = /\.d\.[cm]?ts$/i;

function moduleName(pkg: ApiPackage, subpath: string): string {
  return String(pkg.metadata.name) + (subpath === '.' ? '' : subpath.slice(1));
}

function contract(pkg: ApiPackage, subpath: string, manifest: JsonObject): ApiModule {
  const name = moduleName(pkg, subpath);
  const target = exportedTarget(pkg, subpath, false);
  const declaration = exportedTarget(pkg, subpath, true);

  if (!declaration) {
    throw new Error('Public API ' + name + ' needs an explicit source or type export');
  }

  const source = target ?? declaration;
  const projection = { required: false };
  let shape: ApiModule['shape'] = { kind: 'object', members: {} };
  const header = manifest.header;

  if (!record(header) || typeof header.uuid !== 'string' || typeof manifest.namespace !== 'string') {
    throw new Error('Public API ' + name + ' must be owned by a namespaced script pack');
  }

  if (manifestExport(subpath)) {
    const value = scriptOutputManifest(manifest);
    const members: Record<string, ApiShape> = { default: { kind: 'value', value } };

    for (const [key, item] of Object.entries(value)) {
      if (!['default', '__proto__', 'constructor', 'prototype'].includes(key)) {
        members[key] = { kind: 'value', value: item };
      }
    }

    shape = { kind: 'object', members };
  } else if (target && !declarationFile.test(source)) {
    shape = inspect(pkg, name, declaration, projection);
  }

  return {
    subpath, moduleName: name, source, declaration, shape, consumerView: projection.required,
    namespace: manifest.namespace, uuid: header.uuid,
    ...(manifestExport(subpath) ? { manifest } : {}),
    inputs: [...pkg.inputs],
  };
}

/** Resolve public entries to the selected profile's actual pack manifests. */
export async function projectApis(api: PluginContext): Promise<{ project: ApiPackage; modules: ApiModule[] } | undefined> {
  const packageInfo = readPackage(api.root);

  if (!packageInfo || !hasApiExports(packageInfo.metadata)) {
    return;
  }

  if (typeof packageInfo.metadata.name !== 'string' || !packageName.test(packageInfo.metadata.name)) {
    throw new Error('Public API exports require a valid name in package.json');
  }

  const exports = Object.entries(exportsMap(packageInfo.metadata));
  const hasSource = exports.some(([, entry]) => record(entry) && Object.hasOwn(entry, 'source'));

  if (apiPackageMetadata(packageInfo.metadata) && !hasSource) {
    return;
  }

  // The source condition can point at authored files even on the first build.
  const project = hasSource
    ? { ...packageInfo, metadata: {
        name: packageInfo.metadata.name,
        exports: Object.fromEntries(exports.flatMap(([key, entry]) => record(entry) && Object.hasOwn(entry, 'source')
          ? [[key, entry.source]]
          : [])),
      } }
    : packageInfo;

  const owners = api.packs.filter(pack => pack.moduleTypes.includes('script') && pack.namespace);
  const selected = new Set(api.selectedPacks.map(pack => pack.id));

  if (!owners.some(pack => selected.has(pack.id))) {
    return;
  }

  const sources = new Map<string, PackInfo | undefined>();
  const entries = new Map<string, PackInfo>();

  for (const subpath of Object.keys(exportsMap(project.metadata))) {
    if (subpath.includes('*')) {
      throw new Error('Public addon API exports require explicit subpaths: ' + subpath);
    }

    const name = moduleName(project, subpath);
    const file = moduleManifestPath(project.root, project.metadata, name, file => project.inputs.add(file));

    if (!sources.has(file)) {
      const parent = path.dirname(file);
      const local = owners.find(pack => !path.relative(pack.root, parent));
      let owner = local;

      if (!owner) {
        const { manifest, inputs } = await resolveManifest(file, { root: project.root, validate: false });

        inputs.forEach(file => project.inputs.add(file));
        owner = owners.find(pack => record(manifest.header) && manifest.header.uuid === pack.uuid && manifest.namespace === pack.namespace);
      }

      sources.set(file, owner);
    }

    const owner = sources.get(file);

    if (owner && selected.has(owner.id)) {
      entries.set(subpath, owner);
    }
  }

  const modules = [...entries].map(([subpath, owner]) => contract(project, subpath, owner.manifest));

  api.observe([...project.inputs]);

  return modules.length ? { project, modules } : undefined;
}

export function hasBindings(shape: ApiShape): boolean {
  return shape.kind === 'object'
    ? Object.values(shape.members).some(hasBindings)
    : shape.kind === 'function' || shape.kind === 'state' || shape.kind === 'event';
}

export interface ApiImport {
  owner: { namespace: string; uuid: string };
  load(buildTime: boolean): ApiModule | string;
}

export function apiImports(api: PluginContext): (name: string) => Promise<ApiImport | undefined> {
  const packages = new Map<string, ApiPackage | undefined>();
  const manifests = new Map<string, ReturnType<typeof resolveManifest>>();
  const imports = new Map<string, Promise<ApiImport | undefined>>();

  const resolve = async (name: string): Promise<ApiImport | undefined> => {
    const base = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/');

    if (!packageName.test(base)) {
      return;
    }

    if (!packages.has(base)) {
      packages.set(base, readPackage(api.root, base));
    }

    const pkg = packages.get(base);

    if (!pkg) {
      return;
    }

    const published = apiPackageMetadata(pkg.metadata);

    if (!published && !hasApiExports(pkg.metadata)) {
      return;
    }

    const subpath = name === base ? '.' : '.' + name.slice(base.length);
    const file = moduleManifestPath(pkg.root, pkg.metadata, name, file => pkg.inputs.add(file));

    if (!manifests.has(file)) {
      manifests.set(file, resolveManifest(file, { root: pkg.root, validate: false }));
    }

    const { manifest, inputs } = await manifests.get(file)!;
    const header = manifest.header;

    inputs.forEach(file => pkg.inputs.add(file));
    api.observe([...pkg.inputs]);

    if (typeof manifest.namespace !== 'string' || !record(header) || typeof header.uuid !== 'string') {
      throw new Error('Public API ' + name + ' must be owned by a namespaced script pack');
    }

    let checked: ApiModule | undefined;

    return {
      owner: { namespace: manifest.namespace, uuid: header.uuid },
      load(buildTime): ApiModule | string {
        if (published) {
          const entry = exportedTarget(pkg, subpath, false, buildTime ? ['bedrock-core-build'] : []);

          if (!entry || declarationFile.test(entry)) {
            throw new Error('Published API ' + name + ' has no executable client binding');
          }

          api.observe([...pkg.inputs]);

          return entry;
        }

        checked ??= contract(pkg, subpath, manifest);
        api.observe(checked.inputs);

        return checked;
      },
    };
  };

  return (name: string) => {
    if (!imports.has(name)) {
      imports.set(name, resolve(name));
    }

    return imports.get(name)!;
  };
}
