import type { Declaration, Installation } from '../library';
import type { ApiModule, ApiModuleShape } from './types';
import { createModule, type Bindings } from './bindings';

interface Definition {
  readonly module: string;
  readonly shape: ApiModuleShape;
  readonly namespace?: WeakRef<object>;
  readonly path: readonly string[];
}

const definitions = new WeakMap<object, Map<string, Definition>>();
const pendingNamespaces = new Set<object>();

// QuickJS can release a temporary namespace before the next statement. Keep it
// through synchronous module initialization so declarations can take ownership.
function namespaceRef(exports: object): WeakRef<object> {
  if (!pendingNamespaces.size) { void Promise.resolve().then(() => pendingNamespaces.clear()); }

  pendingNamespaces.add(exports);

  return new WeakRef(exports);
}

/** The API library compiler recognizes this checked declaration identity. */
interface ApiDeclaration<T extends object> extends Declaration<T> {
  readonly api: T;
}

/** An API implementation installed and withdrawn by its owning Runtime. */
export type ModuleDeclaration<T extends object> = ApiDeclaration<T>;

/** @internal Attach Builder's checked public entry to its exported implementation objects. */
export function defineApiModule(module: string, shape: ApiModuleShape, exports: object): void {
  const objects = [{ value: exports, path: [] as string[] }, ...Object.entries(shape.members).flatMap(([name, member]) => {
    const value: unknown = Reflect.get(exports, name);

    return member.kind === 'object' && typeof value === 'object' && value !== null ? [{ value, path: [name] }] : [];
  })];

  const namespace = objects.length > 1 ? namespaceRef(exports) : undefined;

  for (const object of objects) {
    let entries = definitions.get(object.value);

    if (!entries) {
      entries = new Map();
      definitions.set(object.value, entries);
    }

    // A module namespace also points back to each of its exported objects.
    entries.set(module, { module, shape, path: object.path, namespace: object.path.length ? namespace : undefined });
  }
}

/** @internal Prepare a generated library factory's per-Runtime implementation. */
export function defineApiDeclaration<T extends object>(module: string, shape: ApiModuleShape, declaration: ModuleDeclaration<T>): ModuleDeclaration<T> {
  const entries = definitions.get(declaration.api) ?? new Map<string, Definition>();

  entries.set(module, { module, shape, path: [] });
  definitions.set(declaration.api, entries);

  return declaration;
}

/** Resolve the same checked API contract in another owning addon. */
export function createApiView<T extends object>(bindings: Bindings, namespace: string, api: T): ApiModule<T> {
  const definition = definitions.get(api)?.values().next().value;

  if (!definition) { throw new Error('API object has no generated contract'); }

  let view: unknown = createModule(bindings, namespace, definition.module, definition.shape);

  for (const name of definition.path) {
    if (typeof view !== 'object' || view === null) { throw new Error('Invalid generated API object path'); }

    view = Reflect.get(view, name);
  }

  // Builder checked the object type and its path in the declared module.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
  return view as ApiModule<T>;
}

/** Publish an exported API object through core.register(); stopping @bedrock-core withdraws its entries. */
export function registerModule<T extends object>(api: T): ModuleDeclaration<T> {
  // An authored declaration owns its module across uninstall and reinstall.
  let namespaces: Map<Definition, object> | undefined;

  function implementation(entry: Definition): object {
    const name = entry.path[0];

    if (name === undefined) { return api; }

    const retained = namespaces?.get(entry);

    if (retained) { return retained; }

    const namespace = entry.namespace?.deref();

    if (!namespace && Object.keys(entry.shape.members).length > 1) {
      throw new Error(`The API namespace for '${entry.module}' is unavailable. Register the module namespace to publish all exports.`);
    }

    const exports = namespace ?? { [name]: api };

    (namespaces ??= new Map()).set(entry, exports);

    return exports;
  }

  for (const entry of definitions.get(api)?.values() ?? []) { implementation(entry); }

  return {
    api,
    install(core, lifetime): Installation<T> {
      const entries = definitions.get(api);

      if (!entries?.size) {
        throw new Error('registerModule() requires a generated contract from a Builder public API entry or library factory');
      }

      for (const entry of entries.values()) {
        lifetime.defer(core.api.provideModule(entry.module, entry.shape, implementation(entry)));
      }

      return { value: api };
    },
  };
}
