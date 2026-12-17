import fs from 'node:fs';
import path from 'node:path';
import type { ESTree, ModuleEvaluation, ModuleEvaluationOptions, TransformHandler, PluginContext } from '@bedrock-core/builder';

type JavaScript = PluginContext['javascript'];

const runtimeModules = new Set(['@bedrock-core/i18n', '@bedrock-core/server/i18n']);
const capture = '__bedrockCoreI18nCapture';

export interface ResourceEntry {
  file: string;
  code: string;
}

export interface ResourceEvaluation {
  resources: Map<string, unknown>;
  source?: {
    file: string;
    exportName: string;
    locales: Record<string, unknown>;
    options: { namespace?: string; defaultLocale?: string };
  };
  inputs: readonly string[];
}

export function creation(code: string, file: string, { parseSync, Visitor }: JavaScript): ESTree.CallExpression | undefined {
  if (!code.includes('createI18n')) { return undefined; }

  const { program } = parseSync(file, code);
  const names = new Set<string>();
  const namespaces = new Set<string>();

  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type'
      || !runtimeModules.has(statement.source.value)) { continue; }

    for (const specifier of statement.specifiers) {
      if (specifier.type === 'ImportNamespaceSpecifier') {
        namespaces.add(specifier.local.name);
      } else if (specifier.type === 'ImportSpecifier' && specifier.importKind !== 'type'
        && (specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value) === 'createI18n') {
        names.add(specifier.local.name);
      }
    }
  }

  let call: ESTree.CallExpression | undefined;

  new Visitor({
    CallExpression(node): void {
      const callee = node.callee;
      const matches = (callee.type === 'Identifier' && names.has(callee.name))
        || (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && namespaces.has(callee.object.name)
          && (callee.computed
            ? callee.property.type === 'Literal' && callee.property.value === 'createI18n'
            : callee.property.type === 'Identifier' && callee.property.name === 'createI18n'));

      if (!matches) { return; }

      if (call) { throw new Error(file + ': export one createI18n instance per owning pack'); }

      call = node;
    },
  }).visit(program);

  return call;
}

export function findEntry(directory: string, inputs: Set<string>, javascript: JavaScript): ResourceEntry | undefined {
  let entry: ResourceEntry | undefined;

  for (const extension of ['ts', 'js', 'mts', 'mjs']) {
    const file = path.join(directory, 'index.' + extension);

    inputs.add(file);

    if (!fs.existsSync(file)) { continue; }

    const code = fs.readFileSync(file, 'utf8');
    const call = creation(code, file, javascript);

    if (!call) { continue; }

    if (entry) { throw new Error(directory + ': multiple i18n entry modules'); }

    let name = capture;

    while (code.includes(name)) { name += '_'; }

    const draft = new javascript.RolldownMagicString(code);

    draft.overwrite(call.callee.start, call.callee.end, name);
    draft.append('\nfunction ' + name + '(locales, options = {}) { return { '
      + capture + ': { locales, options } }; }\n');
    entry = { file, code: draft.toString() };
  }

  return entry;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function evaluateResources(files: readonly string[], entry: ResourceEntry | undefined,
  evaluate: (settings: ModuleEvaluationOptions) => Promise<ModuleEvaluation>,
  settings: Pick<ModuleEvaluationOptions, 'tsconfig' | 'aliases'> = {}): Promise<ResourceEvaluation> {
  const resources = new Map<string, unknown>();

  if (!files.length && !entry) { return { resources, inputs: [] }; }

  const imports = files.map((file, index) => 'import * as R' + index + ' from ' + JSON.stringify(file) + ';');

  if (entry) { imports.push('import * as Entry from ' + JSON.stringify(entry.file) + ';'); }

  const { value, inputs } = await evaluate({
    ...settings,
    entryCode: [...imports, 'export default { resources: [' + files.map((_, index) => 'R' + index).join(', ')
    + '], entry: ' + (entry ? 'Entry' : 'undefined') + ' };'].join('\n'),
    sourceOverrides: entry && { [entry.file]: entry.code },
  });

  if (!record(value) || !Array.isArray(value.resources)) {
    throw new Error('Expected compiled i18n resource modules');
  }

  for (const [index, module] of value.resources.entries()) {
    if (!record(module) || !Object.hasOwn(module, 'default')) {
      throw new Error(files[index] + ' must default-export a nested object of strings');
    }

    resources.set(files[index], await module.default);
  }

  if (!entry || !record(value.entry)) { return { resources, inputs }; }

  const exports = Object.entries(value.entry);
  const values = await Promise.all(exports.map(([, value]) => value));
  const instances = [...new Set(values)].filter((value): value is Record<string, unknown> =>
    record(value) && Object.hasOwn(value, capture));
  const instance = instances[0];
  const captured = instance?.[capture];

  if (instances.length !== 1 || !record(captured) || !record(captured.locales) || !record(captured.options)) {
    throw new Error(entry.file + ' must export one createI18n instance with locale objects');
  }

  const { namespace, defaultLocale } = captured.options;

  if ((namespace !== undefined && typeof namespace !== 'string')
    || (defaultLocale !== undefined && typeof defaultLocale !== 'string')) {
    throw new Error(entry.file + ': namespace and defaultLocale must be strings');
  }

  return { resources, inputs, source: { file: entry.file, exportName: exports[values.indexOf(instance)][0], locales: captured.locales, options: { namespace, defaultLocale } } };
}

export function bindBundle(code: string, file: string, artifact: string, javascript: JavaScript, library = false): ReturnType<TransformHandler> {
  const call = creation(code, file, javascript);

  if (!call) { return null; }

  const first = call.arguments[0];

  if (!first || first.type === 'SpreadElement') {
    throw new Error(file + ': pass locale objects as the first createI18n argument');
  }

  const output = new javascript.RolldownMagicString(code);
  let name = '__builderI18nBundle';

  while (code.includes(name)) { name += '_'; }

  output.overwrite(first.start, first.end, name);

  if (library) {
    const options = call.arguments[1];

    if (options) {
      output.prependLeft(options.start, '{ ...(');
      output.appendLeft(options.end, '), asDefault: false }');
    } else {
      output.appendLeft(first.end, ', { asDefault: false }');
    }
  }

  output.append('\nimport ' + name + ' from ' + JSON.stringify('virtual:artifact/' + artifact) + ';\n');

  return { code: output.toString(), map: output.generateMap({ source: file, includeContent: true }) };
}
