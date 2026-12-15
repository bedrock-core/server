import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export interface ApiPackage {
  root: string;
  metadata: Record<string, unknown>;
  inputs: Set<string>;
}

export const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
export const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export const inside = (root: string, file: string): boolean => {
  const relative = path.relative(root, file);

  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export function readPackage(root: string, name?: string): ApiPackage | undefined {
  root = path.resolve(root);
  const inputs = new Set<string>([path.join(root, 'package.json')]);
  const require = createRequire(path.join(root, 'package.json'));
  const candidates = name === undefined
    ? [path.join(root, 'package.json')]
    : (require.resolve.paths(name) ?? []).map(directory => path.join(directory, name, 'package.json'));

  for (const candidate of candidates) {
    inputs.add(candidate);
    inputs.add(path.dirname(candidate));

    if (!existsSync(candidate)) {
      continue;
    }

    const file = realpathSync(candidate);

    inputs.add(file);
    const metadata: unknown = JSON.parse(readFileSync(file, 'utf8'));

    if (!record(metadata) || (name !== undefined && metadata.name !== name)) {
      throw new Error(`Package ${name ?? root} must declare its exact installed package name in ${file}`);
    }

    return { root: path.dirname(file), metadata, inputs };
  }

  return undefined;
}

export function exportsMap(metadata: Record<string, unknown>): Record<string, unknown> {
  const exports = metadata.exports;

  return record(exports) && Object.keys(exports).some(key => key.startsWith('.')) ? exports : { '.': exports };
}

function target(value: unknown, types: boolean, conditions: readonly string[] = []): string | undefined {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(item => target(item, types, conditions)).find(item => item !== undefined);
  }

  if (!record(value)) {
    return;
  }

  for (const condition of types ? ['types', ...conditions, 'import', 'default', 'require'] : [...conditions, 'import', 'default', 'require']) {
    const found = target(value[condition], types, conditions);

    if (found !== undefined) {
      return found;
    }
  }

  return undefined;
}

export function exportedTarget(pkg: ApiPackage, subpath: string, types: boolean, conditions: readonly string[] = []): string | undefined {
  const exports = exportsMap(pkg.metadata);
  const value = exports[subpath];

  if (value === undefined) {
    const patterns = Object.keys(exports).filter(key => key.includes('*')).sort((a, b) => b.length - a.length);

    for (const pattern of patterns) {
      const [before, after] = pattern.split('*');

      if (subpath.startsWith(before) && subpath.endsWith(after) && subpath.length >= before.length + after.length) {
        throw new Error(`@bedrock-core public API exports need explicit package subpaths; replace wildcard ${pattern} with named exports`);
      }
    }
  }

  const selected = target(value, types, conditions);

  if (selected === undefined) {
    return;
  }

  if (!selected.startsWith('./') || !inside(pkg.root, path.resolve(pkg.root, selected))) {
    throw new Error(`Public export ${subpath} must target a file inside ${pkg.root}`);
  }

  const file = path.resolve(pkg.root, selected);
  const stem = /\.[cm]?jsx?$/.test(file) ? file.replace(/\.[cm]?jsx?$/, '') : file;
  const candidates = [file, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.d.ts`, path.join(file, 'index.ts'), path.join(file, 'index.js')];

  for (const candidate of candidates) {
    pkg.inputs.add(candidate);

    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      const actual = realpathSync(candidate);

      if (!inside(pkg.root, actual)) {
        throw new Error(`Public export ${subpath} must stay inside ${pkg.root}`);
      }

      pkg.inputs.add(actual);

      return actual;
    }
  }

  throw new Error(`Public export ${subpath} does not exist: ${file}`);
}
