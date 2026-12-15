import { isBuiltin } from 'node:module';
import path from 'node:path';
import * as ts from 'typescript-native/ast';
import { formatDiagnostics, ModuleKind, ModuleResolutionKind, type RawCompilerOptions } from 'typescript-native/sync';
import type { BuildOutputFile, PluginApi } from '@bedrock-core/builder';
import { scriptOutputManifest } from '@bedrock-core/builder/manifest';
import type { ApiModule } from './contracts.ts';
import { hasBindings } from './modules.ts';
import { inside, record } from './package-resolution.ts';
import { clientSource } from './source.ts';
import { findConfigFile, moduleResolutionOptions, programDiagnostics, trackedCompiler } from './typescript.ts';

const literalType = (value: unknown): string => Array.isArray(value)
  ? `readonly [${value.map(literalType).join(',')}]`
  : record(value)
    ? `{${Object.entries(value).map(([key, item]) => `readonly ${JSON.stringify(key)}: ${literalType(item)};`).join('')}}`
    : JSON.stringify(value) ?? 'undefined';
const declarationPath = (file: string): string => /\.d\.[cm]?ts$/.test(file) ? file : file.replace(/\.[cm]?[jt]sx?$/, extension => extension.startsWith('.m') ? '.d.mts' : extension.startsWith('.c') ? '.d.cts' : '.d.ts');

const relativeImport = (from: string, to: string): string => {
  const relative = path.relative(path.dirname(from), to).replaceAll('\\', '/');

  return relative.startsWith('.') ? relative : `./${relative}`;
};

/** Emit client entries, declarations and owning pack identities for public exports. */
export async function emitApiPackage(api: PluginApi, root: string, modules: readonly ApiModule[],
  watchInput: (path: string, kind?: 'file' | 'path') => Promise<void>): Promise<BuildOutputFile[]> {
  const output = path.join(root, '.bedrock-core', 'api-declarations');
  const typeSources = path.join(output, 'types', 'source');
  const inputs = new Set<string>();
  const directories = new Set<string>();
  const files = new Map<string, string>();
  const shared = new Map<string, string>();
  const declarations = new Map<string, string>();
  const origins = new Map<string, ts.SourceFile>();
  const sources = new Map<ApiModule, string>();

  const put = (file: string, text: string): void => {
    const relative = path.relative(output, file).replaceAll('\\', '/');

    if (!inside(output, file) || files.has(relative)) {
      throw new Error('Conflicting API package output: ' + relative);
    }

    files.set(relative, text);
  };

  const identities = new Set<string>();

  for (const module of modules) {
    const { subpath } = module;

    if (!(subpath === '.' || (subpath.startsWith('./') && subpath.slice(2).split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:*]/.test(part))))) {
      throw new Error('Invalid public API export: ' + subpath);
    }

    const stem = subpath === '.' ? 'index' : subpath.slice(2);
    const entry = path.join(output, 'entries', `${stem}.js`);
    const owner = api.packs.find(pack => pack.uuid === module.uuid && pack.namespace === module.namespace)!.manifest;
    const identity = path.join(output, 'identity', `${module.namespace}.json`);

    if (!identities.has(identity)) {
      identities.add(identity);
      put(identity, JSON.stringify(owner));
    }

    if (!Object.keys(module.shape.members).length) {
      sources.set(module, stem);
      continue;
    }

    const sharedImport = (file: string): string => {
      if (!shared.has(file)) {
        shared.set(file, path.join(output, 'shared', `value${shared.size}.js`));
      }

      return relativeImport(entry, shared.get(file)!);
    };

    put(entry, clientSource(module, sharedImport, true));

    if (hasBindings(module.shape)) {
      const evaluator = path.join(output, 'entries', `${stem}.build.js`);

      put(evaluator, clientSource(module, sharedImport));
    }

    if (module.manifest) {
      const manifest = scriptOutputManifest(module.manifest);
      const declaration = [
        `declare const manifest: ${literalType(manifest)};`,
        'export default manifest;',
        ...Object.entries(manifest).filter(([key]) => key !== 'default').map(([key, value], index) => `declare const field${index}: ${literalType(value)}; export { field${index} as ${JSON.stringify(key)} };`),
      ].join('\n');
      const file = path.join(output, 'types', 'entries', `${stem}.d.ts`);

      put(file, declaration);
    } else {
      sources.set(module, stem);
    }
  }

  using compiler = trackedCompiler(file => inputs.add(file), directory => directories.add(directory));
  const tsconfig = findConfigFile(root, file => inputs.add(file));
  const configured = tsconfig && compiler.parseConfigFile(tsconfig);
  const options: RawCompilerOptions = {
    ...(configured ? moduleResolutionOptions(configured.options) : {}),
    target: ts.ScriptTarget.ESNext, module: ModuleKind.ESNext, moduleResolution: ModuleResolutionKind.Bundler,
    strict: true, skipLibCheck: true, allowJs: true, composite: false, incremental: false,
    noEmit: false, declaration: true, declarationMap: false, emitDeclarationOnly: true, declarationDir: undefined,
    resolveJsonModule: true, allowImportingTsExtensions: true, types: [], rootDir: root, outDir: typeSources,
  };

  const program = compiler.createProgram([...new Set([...sources.keys()].map(module => module.declaration))], options);
  const emitted = program.emitToString();
  const diagnostics = [...programDiagnostics(program), ...emitted.diagnostics];

  if (diagnostics.length) {
    throw new Error(formatDiagnostics(diagnostics, compiler));
  }

  for (const [file, emittedFile] of emitted.outputFiles) {
    const destination = path.resolve(file);
    const origin = emittedFile.sourceFileName && program.getSourceFile(emittedFile.sourceFileName);

    declarations.set(destination, emittedFile.text);

    if (origin) {
      origins.set(destination, origin);
    }
  }

  for (const name of program.getSourceFileNames()) {
    if (!/\.d\.[cm]?ts$/.test(name) || !inside(root, name) || path.normalize(name).split(path.sep).includes('node_modules')) {
      continue;
    }

    const source = program.getSourceFile(name);

    if (source?.isDeclarationFile) {
      const destination = path.join(typeSources, path.relative(root, source.fileName));

      declarations.set(destination, source.text);
      origins.set(destination, source);
    }
  }

  const copied = new Set<string>();

  using resolver = compiler.createModuleResolver(options);

  const ambient = (file: ts.SourceFile, seen = new Set<string>()): boolean => {
    if (seen.has(file.fileName)) {
      return false;
    }

    seen.add(file.fileName);

    return file.statements.some(node => ts.isModuleDeclaration(node)
      || (ts.isImportDeclaration(node) && !node.importClause && ts.isStringLiteral(node.moduleSpecifier)
        && ((): boolean => {
          const target = resolver.resolveModuleName(node.moduleSpecifier.text, path.dirname(file.fileName)).resolvedModule;
          const source = target && program.getSourceFile(target.resolvedFileName);

          return source ? ambient(source, seen) : false;
        })()));
  };

  const copyDeclaration = async (file: string): Promise<void> => {
    file = path.resolve(file);

    if (copied.has(file)) {
      return;
    }

    copied.add(file);
    const original = declarations.get(file);

    if (original === undefined) {
      throw new Error(`Missing public declaration dependency: ${file}`);
    }

    const parsed = compiler.createSourceFile(file, original);
    const origin = origins.get(file);
    const specifiers = new Set<string>();
    const edits: { start: number; end: number; text: string }[] = [];

    const addSpecifier = (specifier: ts.StringLiteral): void => {
      specifiers.add(specifier.text);

      if (specifier.text.startsWith('.') && /\.(tsx?|mts|cts)$/.test(specifier.text) && !/\.d\.[cm]?ts$/.test(specifier.text)) {
        const rewritten = specifier.text.replace(/\.(tsx?|mts|cts)$/, extension => extension === '.mts' ? '.mjs' : extension === '.cts' ? '.cjs' : '.js');

        edits.push({ start: specifier.getStart(), end: specifier.end, text: JSON.stringify(rewritten) });
      }
    };

    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        if (ts.isImportDeclaration(node) && !node.importClause && origin) {
          const resolved = resolver.resolveModuleName(node.moduleSpecifier.text, path.dirname(origin.fileName)).resolvedModule;
          const target = resolved && program.getSourceFile(resolved.resolvedFileName);

          if (!target || !ambient(target)) {
            edits.push({ start: node.getStart(), end: node.end, text: '' });

            return;
          }
        }

        addSpecifier(node.moduleSpecifier);
      }

      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        addSpecifier(node.argument.literal);
      }

      node.forEachChild(visit);
    };

    try {
      visit(parsed.sourceFile);

      for (const ref of parsed.sourceFile.referencedFiles) {
        specifiers.add(`./${ref.fileName}`);
      }
    } finally {
      parsed.dispose();
    }

    for (const specifier of specifiers) {
      if (specifier.startsWith('.')) {
        const target = path.resolve(path.dirname(file), specifier);
        const candidates = [target, declarationPath(target), `${target}.d.ts`, path.join(target, 'index.d.ts')];
        let found = candidates.find(candidate => declarations.has(candidate));

        if (!found) {
          const authored = path.join(root, path.relative(typeSources, target));
          const existing = program.getSourceFile(authored);

          if (existing?.isDeclarationFile && inside(root, authored)) {
            declarations.set(target, existing.text);
            origins.set(target, existing);
            found = target;
          }
        }

        if (!found) {
          throw new Error(`Cannot resolve public declaration ${specifier} from ${file}`);
        }

        await copyDeclaration(found);
      }
    }

    let rewritten = original;

    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
    }

    put(file, rewritten);
  };

  const checker = program.getProject().checker;

  for (const [module, stem] of sources) {
    const authored = path.join(typeSources, declarationPath(path.relative(root, module.declaration)));

    await copyDeclaration(authored);
    const wrapper = path.join(output, 'types', 'entries', `${stem}.d.ts`);
    const source = relativeImport(wrapper, authored).replace(/\.d\.([cm]?)ts$/, '.$1js');
    const file = program.getSourceFile(module.declaration);
    const symbol = file && checker.getSymbolAtLocation(file);
    const hasDefault = symbol && checker.getExportsOfModule(symbol).some(entry => entry.name === 'default');
    const lines = module.consumerView
      ? [
          `import type { ApiModule } from '@bedrock-core/server-runtime/api';`,
          `import type * as Authored from ${JSON.stringify(source)};`,
          `export type * from ${JSON.stringify(source)};`,
          ...Object.entries(module.shape.members).map(([name, shape], member) => shape.kind === 'local'
            ? `export { ${JSON.stringify(name)} } from ${JSON.stringify(source)};`
            : `declare const member${member}: ApiModule<typeof Authored[${JSON.stringify(name)}]>; export { member${member} as ${JSON.stringify(name)} };`),
        ]
      : [`export * from ${JSON.stringify(source)};`];

    if (hasDefault && (!module.consumerView || !Object.hasOwn(module.shape.members, 'default'))) {
      lines.push(`export ${module.consumerView ? 'type ' : ''}{ default } from ${JSON.stringify(source)};`);
    }

    put(wrapper, lines.join('\n'));
  }

  if (shared.size) {
    const bundle = await api.bundle({
      cwd: root,
      tsconfig: tsconfig || undefined,
      input: Object.fromEntries([...shared].map(([input, target]) => [path.basename(target, '.js'), input])),
      platform: 'neutral',
      external: id => id.startsWith('@minecraft/') || id.startsWith('@bedrock-core/') || isBuiltin(id),
    });

    try {
      const { output: chunks } = await bundle.generate({ format: 'esm', dir: path.join(output, 'shared') });
      const names = new Set(chunks.map(chunk => chunk.fileName));

      for (const chunk of chunks) {
        if (chunk.type !== 'chunk' || [...chunk.imports, ...chunk.dynamicImports].some(id => !names.has(id))) {
          throw new Error('Shared API values must be engine-free and self-contained');
        }

        put(path.join(output, 'shared', chunk.fileName), chunk.code);
      }
    } finally {
      (await bundle.watchFiles).forEach(file => inputs.add(file));
      await bundle.close();
    }
  }

  await Promise.all([
    ...[...inputs].map(file => watchInput(file)),
    ...[...directories].filter(directory => !inputs.has(directory)).map(directory => watchInput(directory, 'path')),
  ]);

  return [...files].map(([path, content]) => ({ path, content }));
}
