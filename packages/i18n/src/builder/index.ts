import { realpathSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { isBehaviorPack, isResourcePack, type Artifact, type BuildPlugin, type BuildHooks, type TransformOptions, type PackInfo } from '@bedrock-core/builder';
import { planI18n } from './compile.ts';
import { discoverI18nLibs, LOCALE_FILE_RE } from './libs.ts';
import { bindBundle, creation, evaluateResources } from './source.ts';
import type { I18nSettings, TranslationPack } from './types.ts';
import { fetchVanillaLang } from './vanilla.ts';

export { compileI18n } from './standalone.ts';
export { parseLang } from './lang.ts';
export type { I18nOptions, I18nResult, I18nSettings, TranslationBundle, TranslationPack } from './types.ts';

const runtimeImport = '@bedrock-core/generated/i18n';
const entryPattern = /^index\.(?:ts|js|mts|mjs)$/;
const languagePattern = /^texts\/[a-z]{2}_[A-Z]{2}\.lang$/;

function sourceKey(file: string): string {
  const path = resolve(file);

  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export function i18n(settings: I18nSettings = {}): BuildPlugin {
  return {
    name: 'i18n', filter: { kind: 'resource' },
    configResolved(api): BuildHooks {
      const { javascript, parseJson } = api;
      const selected = settings.resourcePack ?? settings.owner;

      if (settings.owner && settings.resourcePack && settings.owner !== settings.resourcePack) {
        throw new Error('i18n owner and resourcePack must select the same resource pack');
      }

      const directory = relative(api.root, resolve(api.root, settings.sourceDir ?? 'texts')).replaceAll('\\', '/');

      if (isAbsolute(settings.sourceDir ?? '') || !/^texts(?:\/[\w.-]+)*$/.test(directory)) {
        throw new Error('i18n sourceDir must be inside resource pack texts/');
      }

      if (selected && !api.packs.some(pack => isResourcePack(pack) && pack.id === selected)) {
        throw new Error('Unknown i18n resource pack: ' + selected);
      }

      const resources = api.selectedPacks.filter(pack => !selected || pack.id === selected);

      const sourceName = (path: string): string => path.startsWith(directory + '/') ? path.slice(directory.length + 1) : '';
      const linked = (pack: PackInfo): PackInfo[] => api.packs.filter(candidate =>
        isBehaviorPack(candidate) && candidate.dependencies.includes(pack.id));
      const discoveryInputs = new Set<string>();
      const libraries = discoverI18nLibs(api.root, discoveryInputs);
      const active = resources.filter(pack => (libraries.length > 0 && pack.namespace) || pack.files.some((file) => {
        const name = sourceName(file.path);

        return (entryPattern.test(name) && creation(readFileSync(file.absolutePath, 'utf8'), file.absolutePath, javascript) !== undefined)
          || LOCALE_FILE_RE.test(name) || languagePattern.test(file.path);
      }) || linked(pack).some(owner => owner.files.some(file => languagePattern.test(file.path))));

      api.observe([...discoveryInputs]);
      const activeIds = new Set(active.map(pack => pack.id));
      const usesTranslations = (pack: PackInfo): boolean => activeIds.has(pack.id) || pack.dependencies.some(id => activeIds.has(id));
      const authored = new Map(active.flatMap(pack => pack.files.filter(file => entryPattern.test(sourceName(file.path)))
        .map(file => [sourceKey(file.absolutePath), pack.id] as const)));
      const bindings = JSON.stringify([...authored]);
      const artifactId = (id: string): string => 'i18n:' + id + ':bundle';
      const vanillaExtensionModule = runtimeImport + '-vanilla';
      const downloads = new Map<string, ReturnType<typeof fetchVanillaLang>>();

      const fetchVanilla: typeof fetchVanillaLang = (locale, options) => {
        let pending = downloads.get(locale);

        if (!pending) {
          pending = fetchVanillaLang(locale, options);
          downloads.set(locale, pending);
        }

        return pending;
      };

      const transform: TransformOptions[] = [];

      for (const target of ['build-time', 'runtime'] as const) {
        for (const library of libraries) {
          const root = resolve(realpathSync(library.pkgDir), relative(library.pkgDir, library.dir));

          transform.push({
            filter: { target, id: /\/index\.[cm]?[jt]s$/ },
            includeLinked: true, when: usesTranslations,
            cache: JSON.stringify([library.namespace, active.map(resource => [resource.id, resource.namespace])]),
            handler(code, id, { pack }) {
              if (!entryPattern.test(relative(root, id)) || !creation(code, id, javascript)) { return null; }

              const owners = active.filter(resource => resource.id === pack.id || pack.dependencies.includes(resource.id));
              const owner = owners.length === 1 ? owners[0] : owners.find(resource => resource.namespace === pack.namespace);

              if (!owner && owners.length > 1) { throw new Error(pack.id + ': ambiguous translation owner for ' + library.name); }

              return owner ? bindBundle(code, id, artifactId(owner.id) + ':' + library.namespace, javascript, true) : null;
            },
          });
        }

        transform.push({
          filter: { target, id: '**/' + directory + '/index.*' }, cache: bindings,
          includeLinked: true, when: usesTranslations,
          handler(code, id) {
            const owner = authored.get(sourceKey(id));

            if (!owner) { return null; }

            return bindBundle(code, id, artifactId(owner), javascript);
          },
        });
      }

      const buildPack: BuildHooks['buildPack'] = {
        when: pack => activeIds.has(pack.id),
        filter: { id: ['texts/*', directory + '/*', '*.json*', 'manifest.*'] },
        readManifests: true,
        artifacts: pack => ({ producesPrefixes: ['i18n:' + pack.id + ':'] }),
        cache: settings.vanilla ? undefined : JSON.stringify([settings, libraries, [...activeIds], api.packs.map(pack => [pack.id, pack.display, pack.dependencies])]),
        async handler(pack) {
          const file = this.files[0];

          await Promise.all([...discoveryInputs].map(path => this.watchFile(path)));
          const consumers = linked(pack);
          const displayOwners = consumers.filter(owner => (!owner.namespace || owner.namespace === pack.namespace)
            && active.filter(candidate => owner.dependencies.includes(candidate.id)).length === 1);
          const destinations = [...displayOwners, pack];
          const display = displayOwners[0]?.display ?? pack.display;
          const metadata = {
            name: display?.name !== 'pack.name' ? display?.name ?? '' : '',
            description: display?.description !== 'pack.description' ? display?.description ?? '' : '',
            creator: display?.authors?.join(', ') ?? '',
          };
          const packs: TranslationPack[] = [...destinations, ...consumers.filter(owner => !displayOwners.includes(owner))]
            .map(owner => ({
              path: owner.root, kind: owner.kind,
              aliases: destinations.includes(owner)
                ? {
                    ...(owner.displayKeys.includes('pack.name') ? { name: 'pack.name' } : {}),
                    ...(owner.displayKeys.includes('pack.description') ? { description: 'pack.description' } : {}),
                  }
                : {},
            }));
          const moduleName = runtimeImport + '/' + pack.id;
          const typesDir = join(api.root, '.bedrock-core', 'generated', 'i18n', pack.id);
          const { result, pending, language, clientTables } = await planI18n({
            ...settings, root: api.root, sourceDir: join(pack.root, directory), namespace: pack.namespace ?? '',
            packs, metadata, moduleName, typesDir, warn: message => console.warn('[i18n:' + pack.id + '] ' + message),
          }, (files, entry) => evaluateResources(files, entry, evaluation => this.evaluateModule(file, evaluation),
            { tsconfig: settings.tsconfig }), { javascript, parseJson }, { fetchVanilla, vanillaExtensionModule, libraries });

          await Promise.all(result.inputs.map(path => this.watchFile(path)));

          if (!result.bundle) { return; }

          this.consume(result.inputs.filter((path) => {
            const name = relative(pack.root, path).replaceAll('\\', '/');

            return name.startsWith(directory + '/') && (/\.[cm]?[jt]sx?$/.test(name) || LOCALE_FILE_RE.test(sourceName(name)));
          }));
          const artifacts: Artifact[] = [
            { kind: 'intermediate', id: artifactId(pack.id), value: { ...result.bundle } },
            { kind: 'intermediate', id: 'i18n:' + pack.id + ':languages', value: clientTables },
          ];

          for (const branch of new Set(libraries.map(library => library.namespace))) {
            const prefix = branch + '.';
            const local = <T>(entries: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(entries)
              .filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value]));
            const bundle = result.bundle;

            artifacts.push({ kind: 'intermediate', id: artifactId(pack.id) + ':' + branch, value: {
              namespace: bundle.namespace + '.' + branch, defaultLocale: bundle.defaultLocale, libs: [],
              args: local(bundle.args), locales: Object.fromEntries(Object.entries(bundle.locales).map(([locale, table]) => [locale, local(table)])),
            } });
          }

          for (const owner of [...consumers, pack]) {
            const dependencies = active.filter(resource => resource.id === owner.id || owner.dependencies.includes(resource.id));

            artifacts.push({
              kind: 'module', pack: owner.id, id: `virtual:i18n/${pack.id}`,
              imports: dependencies.length === 1 ? [moduleName, runtimeImport] : [moduleName],
              code: 'export { default } from ' + JSON.stringify('virtual:artifact/' + artifactId(pack.id)) + ';',
            });
          }

          for (const owner of destinations) {
            for (const [locale, translation] of language.get(owner.root) ?? []) {
              artifacts.push({ kind: 'lang', pack: owner.id, locale, ...translation });
            }
          }

          for (const declaration of result.declarations) {
            const fileName = basename(declaration).replace('.generated', '');
            let content = pending.get(declaration)!;

            if (fileName === 'i18n.d.ts' && active.length === 1) {
              content += '\ndeclare module ' + JSON.stringify(runtimeImport)
                + ' { export { default } from ' + JSON.stringify(moduleName) + '; }\n';
            }

            if (fileName === 'vanilla.d.ts' && pack.id === active[0].id) {
              content += '\ndeclare module ' + JSON.stringify(vanillaExtensionModule)
                + ' { export type { VanillaResources } from ' + JSON.stringify(moduleName + '-vanilla') + '; }\n';
            }

            artifacts.push({ kind: 'declaration', path: 'i18n/' + pack.id + '/' + fileName, content });
          }

          return artifacts;
        },
      };

      return { transform, buildPack };
    },
  };
}

export default i18n;
