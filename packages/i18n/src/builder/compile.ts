import fs from 'node:fs';
import path from 'node:path';
import type { PluginContext } from '@bedrock-core/builder';
import { findEntry, type ResourceEntry, type ResourceEvaluation } from './source.ts';
import { bundleDtsText, resourceExtensionsDtsText } from './dts.ts';
import { flattenNesting, templateVars, toPositional } from './interp.ts';
import { manifestAliasEntries, parseLang, stripGeneratedSection, stripAllGeneratedSections, stripLangEntries, upsertGeneratedSection } from './lang.ts';
import { discoverI18nLibs, localeFiles, LOCALE_FILE_RE } from './libs.ts';
import { scanVanillaUsage, walkSources } from './scan.ts';
import { checkParity, checkPlurals, checkVarParity, flattenResources, pluralBase } from './tree.ts';
import { fetchVanillaLang, vanillaDtsText, VANILLA_LANG_URL_TEMPLATE } from './vanilla.ts';
import type { I18nOptions, I18nResult, JsonFormatting, TranslationBundle } from './types.ts';

type Table = Map<string, string>;
type LanguageOutputs = Map<string, Map<string, { entries: Record<string, string>; replace: string[] }>>;

interface TranslationPlan {
  result: I18nResult;
  pending: Map<string, string>;
  language: LanguageOutputs;
  clientTables: Record<string, Record<string, string>>;
}

interface LibraryGroup {
  byLocale: Map<string, Table>;
  allPaths: Set<string>;
  typeRefs: string[];
  names: string[];
  defaultTable: Table;
}

const BEDROCK_LOCALES = new Set([
  'bg_BG', 'cs_CZ', 'da_DK', 'de_DE', 'el_GR', 'en_GB', 'en_US', 'es_ES', 'es_MX',
  'fi_FI', 'fr_CA', 'fr_FR', 'hu_HU', 'id_ID', 'it_IT', 'ja_JP', 'ko_KR', 'nb_NO',
  'nl_NL', 'pl_PL', 'pt_BR', 'pt_PT', 'ru_RU', 'sk_SK', 'sv_SE', 'tr_TR', 'uk_UA',
  'zh_CN', 'zh_TW',
]);

function jsonText(value: unknown, pretty?: JsonFormatting | false): string {
  const tab = pretty && pretty.indent === 'tab';
  const indent = pretty ? (tab ? '\t' : ' ').repeat(Math.max(1, Math.trunc(pretty.size ?? (tab ? 1 : 2)))) : undefined;

  return indent ? `${JSON.stringify(value, null, indent)}\n` : JSON.stringify(value);
}

function sorted(table: Table): Record<string, string> {
  return Object.fromEntries([...table.keys()].sort().map(key => [key, table.get(key)!]));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function planI18n(options: I18nOptions,
  evaluate: (files: readonly string[], entry?: ResourceEntry) => Promise<ResourceEvaluation>,
  { javascript, parseJson }: Pick<PluginContext, 'javascript' | 'parseJson'>,
  build?: { fetchVanilla: typeof fetchVanillaLang; vanillaExtensionModule?: string; libraries: ReturnType<typeof discoverI18nLibs> }): Promise<TranslationPlan> {
  const staged = build !== undefined;
  const fetchVanilla = build?.fetchVanilla ?? fetchVanillaLang;

  options.signal?.throwIfAborted();
  const root = path.resolve(options.root);
  const sourceDir = path.resolve(root, options.sourceDir ?? 'i18n');
  const outputDir = path.resolve(root, options.outputDir ?? '.bedrock-core/generated/i18n');
  const typesDir = path.resolve(root, options.typesDir ?? outputDir);
  const namespace = options.namespace;
  const inputs = new Set<string>([sourceDir]);
  const entry = findEntry(sourceDir, inputs, javascript);
  const ownFiles = entry ? new Map<string, string>() : localeFiles(sourceDir);
  const packs = (options.packs ?? []).map(pack => ({ ...pack, path: path.resolve(root, pack.path) }));
  const libs = build?.libraries ?? discoverI18nLibs(options.dependencyRoot ?? root, inputs);
  const libraryFiles = libs.map(lib => ({ lib, resources: localeFiles(lib.dir) }));
  const modules = [...new Set([...ownFiles.values(), ...libraryFiles.flatMap(lib => [...lib.resources.values()])])];
  const evaluated = await evaluate(modules, entry);

  evaluated.inputs.forEach(file => inputs.add(file));
  const source = evaluated.source;
  const defaultLocale = options.defaultLocale ?? source?.options.defaultLocale ?? 'en_US';
  const files = source ? new Map(Object.keys(source.locales).map(locale => [locale, source.file])) : ownFiles;
  const warnings: string[] = [];
  const errors: string[] = [];
  const pending = new Map<string, string>();
  const declarations: string[] = [];
  const result: I18nResult = { files: [], inputs: [], declarations, warnings, ...(source ? { entry: source.file } : {}) };
  const clientTables: Record<string, Record<string, string>> = {};
  const language: LanguageOutputs = new Map();
  const localeNames = new Set(files.keys());

  for (const { resources } of libraryFiles) {
    for (const locale of resources.keys()) { localeNames.add(locale); }
  }

  if (options.metadata) {
    localeNames.add(defaultLocale);
  }

  for (const pack of packs) {
    const directory = path.join(pack.path, 'texts');

    inputs.add(directory);

    if (fs.existsSync(directory)) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const match = /^([a-z]{2}_[A-Z]{2})\.lang$/.exec(entry.name);

        if (match && entry.isFile()) {
          localeNames.add(match[1]);
        }
      }
    }
  }

  if (options.tsconfig) {
    inputs.add(path.resolve(root, options.tsconfig));
  }

  function warn(scope: string, text: string): void {
    const warning = `${scope}: ${text}`;

    warnings.push(warning);
    options.warn?.(warning);
  }

  function error(scope: string, text: string): void {
    errors.push(`${scope}: ${text}`);
  }

  function problem(scope: string, text: string): void {
    if (options.strict === false) {
      warn(scope, text);
    } else {
      error(scope, text);
    }
  }

  function assertValid(): void {
    options.signal?.throwIfAborted();

    if (errors.length) {
      throw new Error(`i18n compilation failed:\n${errors.join('\n')}`);
    }
  }

  if (source?.options.namespace !== undefined && source.options.namespace !== namespace) {
    error('namespace', `the authored i18n instance must use its owning manifest namespace (${namespace})`);
  }

  if (options.defaultLocale !== undefined && source?.options.defaultLocale !== undefined && options.defaultLocale !== source.options.defaultLocale) {
    error('defaultLocale', 'the authored instance and stage settings must agree');
  }

  if (!source && fs.existsSync(sourceDir)) {
    for (const entry of fs.readdirSync(sourceDir)) {
      if (/\.d\.(?:ts|mts)$/.test(entry) || /^index\.(?:ts|js|mts|mjs)$/.test(entry)) {
        continue;
      }

      if (/\.(?:ts|js|mts|mjs)$/.test(entry) && !LOCALE_FILE_RE.test(entry)) {
        problem(entry, 'expected a locale resource module named <xx_YY>.ts or <xx_YY>.js');
      }
    }
  }

  assertValid();

  if (!localeNames.size) {
    return { result: { ...result, inputs: [...inputs] }, pending, language, clientTables };
  }

  if (!/^[a-z0-9_]+$/.test(namespace) || namespace === 'minecraft') {
    error('namespace', 'must be lowercase a-z0-9_');
  }

  if (((source || files.size) && !files.has(defaultLocale)) || !localeNames.has(defaultLocale)) {
    error('defaultLocale', `${defaultLocale} has no resource module; it must define the resource shape`);
  }

  for (const locale of localeNames) {
    if (!BEDROCK_LOCALES.has(locale)) {
      problem(locale, 'not a locale code the Bedrock client ships');
    }
  }

  assertValid();

  function load(file: string, scope: string): Table {
    return flattenResources(evaluated.resources.get(file), { error: (key, text) => error(scope + ' ' + key, text) });
  }

  const ownRaw = new Map<string, Table>();

  for (const [locale, file] of files) {
    ownRaw.set(locale, source
      ? flattenResources(source.locales[locale], { error: (key, text) => error(`${locale} ${key}`, text) })
      : load(file, locale));
  }

  if (options.metadata) {
    for (const locale of localeNames) {
      const table = ownRaw.get(locale) ?? new Map<string, string>();

      for (const [key, value] of Object.entries(options.metadata)) {
        const resourceKey = `pack.${key}`;

        if (!table.has(resourceKey)) {
          table.set(resourceKey, value);
        }
      }

      ownRaw.set(locale, table);
    }
  }

  const displayOwner = packs.find(pack => pack.kind === 'behavior') ?? packs[0];

  if (displayOwner?.metadata) {
    for (const locale of localeNames) {
      const file = path.join(displayOwner.path, 'texts', `${locale}.lang`);

      inputs.add(file);
      const authored = fs.existsSync(file) ? parseLang(stripAllGeneratedSections(fs.readFileSync(file, 'utf8'))) : {};
      const table = ownRaw.get(locale) ?? new Map<string, string>();

      for (const field of ['name', 'description'] as const) {
        const key = displayOwner.aliases?.[field] ?? (displayOwner.aliases === undefined ? `pack.${field}` : undefined);
        const value = key ? authored[key] : undefined;

        if (value !== undefined && value !== displayOwner.metadata[field]) {
          table.set(`pack.${field}`, value);
        }
      }

      ownRaw.set(locale, table);
    }
  }

  for (const locale of localeNames) {
    if (!ownRaw.has(locale)) {
      ownRaw.set(locale, new Map());
    }
  }

  const groups = new Map<string, LibraryGroup>();

  for (const { lib, resources } of libraryFiles) {
    if (!resources.size) {
      warn(lib.name, `declares bedrockCore.i18n but ${lib.dir} has no locale modules`);
      continue;
    }

    let group = groups.get(lib.namespace);

    if (!group) {
      group = { byLocale: new Map(), allPaths: new Set(), typeRefs: [], names: [], defaultTable: new Map() };
      groups.set(lib.namespace, group);
    }

    group.names.push(lib.name);
    const typeLocale = resources.has('en_US') ? 'en_US' : [...resources.keys()][0];

    group.typeRefs.push(`${lib.name}/i18n/${typeLocale}`);

    for (const [locale, file] of resources) {
      const flat = load(file, `${lib.name} ${locale}`);
      const table = group.byLocale.get(locale) ?? new Map();

      group.byLocale.set(locale, table);

      for (const [key, value] of flat) {
        if (table.has(key) && table.get(key) !== value) {
          error(`${lib.namespace}.${key}`, `defined with different values by ${group.names.join(', ')}`);
          continue;
        }

        table.set(key, value);
        group.allPaths.add(key);

        if (locale === typeLocale) { group.defaultTable.set(key, value); }
      }
    }
  }

  const own = new Map<string, Table>();
  const overrides = new Map<string, Table>();
  const vanillaOverrides = new Map<string, Table>();

  for (const [locale, raw] of ownRaw) {
    const roots: Table = new Map();
    const replacements: Table = new Map();
    const vanilla: Table = new Map();

    for (const [key, value] of raw) {
      const branch = key.split('.')[0];
      const group = groups.get(branch);

      if (branch === 'vanilla') {
        vanilla.set(key.slice('vanilla.'.length), value);
      } else if (group) {
        if (group.allPaths.has(key.slice(branch.length + 1))) {
          replacements.set(key, value);
        } else {
          problem(`${locale} ${key}`, 'library override must target an existing key');
        }
      } else {
        roots.set(key, value);
      }
    }

    own.set(locale, roots);
    overrides.set(locale, replacements);
    vanillaOverrides.set(locale, vanilla);
  }

  const ownDefault = own.get(defaultLocale)!;

  for (const [locale, table] of own) {
    if (locale === defaultLocale || !files.has(locale)) {
      continue;
    }

    const { missing, extra } = checkParity(ownDefault, table);

    if (missing.length) {
      problem(locale, `keys missing (filled from ${defaultLocale}): ${missing.join(', ')}`);
    }

    if (extra.length) {
      problem(locale, `keys have no ${defaultLocale} counterpart and were dropped: ${extra.join(', ')}`);
    }

    for (const drift of checkVarParity(ownDefault, table)) {
      problem(`${locale} ${drift.path}`, `interpolation variables must match ${defaultLocale}: expected {${drift.expected.join(', ')}}, got {${drift.got.join(', ')}}`);
    }
  }

  for (const [locale, table] of overrides) {
    for (const [key, value] of table) {
      const branch = key.split('.')[0];
      const reference = groups.get(branch)!.defaultTable.get(key.slice(branch.length + 1));

      if (reference !== undefined && templateVars(reference).sort().join('\0') !== templateVars(value).sort().join('\0')) {
        problem(`${locale} ${key}`, 'override must keep the library interpolation variables');
      }
    }
  }

  const combinedDefault = new Map(ownDefault);

  for (const [branch, group] of groups) {
    for (const [key, value] of group.defaultTable) {
      combinedDefault.set(`${branch}.${key}`, value);
    }
  }

  for (const base of checkPlurals(combinedDefault)) {
    problem(base, 'plural group requires its _other form');
  }

  const vanillaTables = new Map<string, Table>();
  let vanillaKeys = new Set<string>();

  if (options.vanilla) {
    const fetchOptions = {
      urlTemplate: options.vanillaLangUrlTemplate ?? VANILLA_LANG_URL_TEMPLATE,
      cacheDir: path.resolve(root, options.cacheDir ?? '.bedrock-core/cache/i18n'),
      maxAgeHours: options.cacheMaxAgeHours ?? 24,
      signal: options.signal,
    };
    const vanillaDefault = await fetchVanilla(defaultLocale, fetchOptions);

    vanillaKeys = new Set(Object.keys(vanillaDefault));
    const sources = [
      ...packs.flatMap(pack => walkSources(pack.path)),
      ...(!packs.some(pack => sourceDir.startsWith(pack.path + path.sep)) ? walkSources(sourceDir) : []),
      ...libs.flatMap(lib => walkSources(path.join(lib.pkgDir, 'src'))),
    ];

    for (const source of sources) {
      inputs.add(source.path);
    }

    const used = [...scanVanillaUsage(sources, vanillaKeys)].sort();

    await Promise.all([...localeNames].map(async (locale) => {
      let table = vanillaDefault;

      if (locale !== defaultLocale) {
        try {
          table = await fetchVanilla(locale, fetchOptions);
        } catch (cause) {
          options.signal?.throwIfAborted();
          warn(locale, `${message(cause)}; falling back to ${defaultLocale} vanilla strings`);
        }
      }

      vanillaTables.set(locale, new Map(used.map(key => [`vanilla.${key}`, table[key] ?? vanillaDefault[key] ?? key])));

      for (const key of vanillaOverrides.get(locale)!.keys()) {
        if (!vanillaKeys.has(key)) {
          problem(`${locale} vanilla.${key}`, 'vanilla override must target an existing key');
        }
      }
    }));
  }

  const tables = new Map<string, Table>();

  for (const locale of localeNames) {
    const combined: Table = new Map();

    for (const [branch, group] of groups) {
      const translated = group.byLocale.get(locale) ?? group.defaultTable;

      for (const [key, value] of group.defaultTable) {
        combined.set(`${branch}.${key}`, translated.get(key) ?? value);
      }

      for (const [key, value] of translated) {
        combined.set(`${branch}.${key}`, value);
      }
    }

    for (const [key, value] of overrides.get(locale)!) {
      combined.set(key, value);
    }

    const localeOwn = own.get(locale)!;

    for (const [key, value] of ownDefault) {
      combined.set(key, localeOwn.get(key) ?? value);
    }

    for (const [key, value] of localeOwn) {
      const base = pluralBase(key);

      if (!combined.has(key) && base !== undefined && ownDefault.has(`${base}_other`)) {
        combined.set(key, value);
      }
    }

    const flat: Table = new Map();

    for (const [key, value] of combined) {
      flat.set(key, flattenNesting(value, reference => combined.get(reference), text => problem(`${locale} ${key}`, text)));
    }

    tables.set(locale, flat);
  }

  const args: Record<string, string[]> = Object.create(null);

  for (const locale of [defaultLocale, ...localeNames]) {
    for (const [key, value] of tables.get(locale)!) {
      const variables = templateVars(value);

      if (!Object.hasOwn(args, key) && variables.length) {
        args[key] = variables;
      }
    }
  }

  const bundle: TranslationBundle = {
    namespace,
    defaultLocale,
    libs: [],
    args: Object.fromEntries(Object.keys(args).sort().map(key => [key, args[key]])),
    extra: {},
    locales: {},
  };

  const extraPacks = [...packs.filter(pack => pack.kind === 'resource'), ...packs.filter(pack => pack.kind === 'behavior')];

  function read(file: string): string {
    inputs.add(file);

    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  }

  const languagePacks = new Set<string>();
  const displayAliases = new Set(packs.flatMap(pack => Object.values(pack.aliases ?? {})));
  const isDisplayAlias = (key: string): boolean => key === 'pack.name' || key === 'pack.description' || displayAliases.has(key);

  for (const locale of localeNames) {
    const extra: Table = new Map();
    const existingEntries: Table = new Map();

    for (const pack of extraPacks) {
      const content = read(path.join(pack.path, 'texts', `${locale}.lang`));

      for (const [key, value] of Object.entries(parseLang(stripGeneratedSection(content, options.section)))) {
        if (!isDisplayAlias(key)) {
          if (existingEntries.has(key) && existingEntries.get(key) !== value) {
            error(`${locale} ${key}`, 'different values in the selected packs');
          }

          existingEntries.set(key, value);
        }
      }

      for (const [key, value] of Object.entries(parseLang(stripAllGeneratedSections(content)))) {
        if (isDisplayAlias(key)) {
          continue;
        }

        if (extra.has(key) && extra.get(key) !== value) {
          error(`${locale} ${key}`, 'different values in the selected packs');
        }

        extra.set(key, value);
      }
    }

    if (extra.size) {
      bundle.extra[locale] = sorted(extra);
    }

    const entries: Table = new Map();

    for (const [key, value] of tables.get(locale)!) {
      const realKey = `${namespace}.${key}`;

      try {
        entries.set(realKey, toPositional(value, args[key] ?? []));
      } catch (cause) {
        error(`${locale} ${key}`, message(cause));
      }
    }

    const nativeEntries = [...vanillaTables.get(locale) ?? []].map(([key, text]) => [key.slice('vanilla.'.length), text] as const);

    clientTables[locale] = Object.fromEntries([...extra, ...nativeEntries, ...entries, ...vanillaOverrides.get(locale)!]);
    const aliases = manifestAliasEntries(entries, namespace);

    for (const [key, value] of entries) {
      if (existingEntries.has(key) && existingEntries.get(key) !== value) {
        error(`${locale} ${key}`, 'authored language entry conflicts with generated translation');
      }
    }

    for (const pack of options.client === false ? [] : packs) {
      const file = path.join(pack.path, 'texts', `${locale}.lang`);
      const existing = read(file);
      const authored = parseLang(stripAllGeneratedSections(existing));
      const packAliases = pack.aliases === undefined ? new Map(aliases) : new Map<string, string>();

      for (const [field, key] of Object.entries(pack.aliases ?? {})) {
        const value = entries.get(`${namespace}.pack.${field}`);

        if (value !== undefined) {
          packAliases.set(key, value);
        }
      }

      for (const field of ['name', 'description'] as const) {
        const key = pack.aliases?.[field] ?? (pack.aliases === undefined ? `pack.${field}` : undefined);

        if (key && (staged || pack.metadata) && authored[key] !== undefined && authored[key] !== pack.metadata?.[field]) {
          packAliases.delete(key);
        }
      }

      if (pack.kind === 'resource' || packAliases.size) {
        const generated = pack.kind === 'resource' ? new Map([...entries, ...vanillaOverrides.get(locale)!, ...packAliases]) : packAliases;

        const locales = language.get(pack.path) ?? new Map();

        locales.set(locale, { entries: Object.fromEntries(generated), replace: [...packAliases.keys()] });
        language.set(pack.path, locales);

        if (!staged) {
          pending.set(file, upsertGeneratedSection(stripLangEntries(existing, new Set(packAliases.keys())), generated, options.section));
          languagePacks.add(pack.path);
        }
      } else if (!staged && fs.existsSync(file) && stripGeneratedSection(existing, options.section) !== existing) {
        pending.set(file, stripGeneratedSection(existing, options.section));
      }
    }

    const runtimeTable = new Map([...tables.get(locale)!, ...(vanillaTables.get(locale) ?? [])]);

    for (const [key, value] of vanillaOverrides.get(locale)!) {
      if (runtimeTable.has(`vanilla.${key}`)) {
        runtimeTable.set(`vanilla.${key}`, value);
      }
    }

    bundle.locales[locale] = sorted(runtimeTable);
  }

  for (const directory of staged ? [] : languagePacks) {
    const file = path.join(directory, 'texts', 'languages.json');
    const catalogs = [file + 'c', file + '5'].filter(candidate => read(candidate));

    if (catalogs.length > 1) { throw new Error('Multiple language catalogs in ' + directory); }

    const source = catalogs[0] ?? file;
    const content = read(source);
    let existing: string[] = [];

    if (content) {
      try {
        const parsed: unknown = parseJson(content, source);

        if (!Array.isArray(parsed) || parsed.some(locale => typeof locale !== 'string')) {
          throw new Error('expected an array of locale codes');
        }

        existing = parsed;
      } catch (cause) {
        warn(file, `invalid language catalogue; rewriting it: ${message(cause)}`);
      }
    }

    pending.set(file, jsonText([...new Set([...existing, ...localeNames])], options.pretty));
  }

  const bundlePath = path.join(outputDir, 'i18n.generated.json');

  if (!staged) { pending.set(bundlePath, jsonText(bundle, options.pretty)); }

  if (options.types !== false) {
    const authoredSource = source?.file ?? files.get(defaultLocale);
    const authoredFile = authoredSource ? path.join(options.declarationRoot ?? root, path.relative(root, authoredSource)) : undefined;
    const relative = authoredFile ? path.relative(options.declarationDir ?? typesDir, authoredFile).replaceAll('\\', '/') : undefined;
    const declarationFile = path.join(typesDir, 'i18n.generated.d.ts');

    const typeOptions = {
      metadata: !!options.metadata,
      moduleName: options.moduleName,
      defaultLocale,
      ownModule: relative ? relative.startsWith('.') ? relative : `./${relative}` : undefined,
      exportName: source?.exportName,
      vanilla: options.vanilla ?? false,
      vanillaExtensionModule: build?.vanillaExtensionModule,
      libs: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([branch, group]) => ({ namespace: branch, typeRefs: group.typeRefs.sort() })),
    };

    pending.set(declarationFile, bundleDtsText(typeOptions));

    if (source) {
      const extensionFile = path.join(typesDir, 'resources.generated.d.ts');

      pending.set(extensionFile, resourceExtensionsDtsText(typeOptions));
      declarations.push(extensionFile);
    }

    declarations.push(declarationFile);

    if (options.vanilla) {
      const vanillaFile = path.join(typesDir, 'vanilla.generated.d.ts');

      pending.set(vanillaFile, vanillaDtsText(vanillaKeys, options.moduleName ? `${options.moduleName}-vanilla` : undefined));
      declarations.push(vanillaFile);
    }
  }

  // Validation and positional conversion finish before any pack or declaration is changed.
  assertValid();

  return { result: { ...result, bundle, bundlePath, files: [...pending.keys()].filter(file => !declarations.includes(file)), inputs: [...inputs] }, pending, language, clientTables };
}
