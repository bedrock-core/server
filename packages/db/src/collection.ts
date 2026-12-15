/**
 * A collection: typed documents keyed by target, stored wherever the target can hold bytes.
 *
 * `for(target)` keeps an identity and a way to find the target again, never the handle it was
 * given — a `Block` goes stale when its chunk unloads, an `Entity` after removal — and every
 * operation re-resolves, at most once per tick. Reads answer `undefined` when the target cannot be
 * reached; writes throw `DbTargetError` naming the collection, because writing to nothing is a bug
 * at the call site. A proxied document (world property keyed by identity) stays readable while its
 * target is unloaded, since the world needs no chunk.
 *
 * Write-through: a `set` or `patch` updates the in-memory document and the dynamic property in the
 * same call — measured at 17 µs there is nothing to flush and nothing to lose. `patch` merges deep:
 * a nested object merges key by key, an array replaces, `undefined` deletes. What is stored is
 * what was written; the schema's `defaults` are filled in on the way out, so a key nobody wrote
 * keeps following its default. Documents are cached by identity once read; a container slot has
 * no identity, so its documents are read each time and never indexed.
 *
 * `all()` walks the collection's index — world properties listing the identities that hold a
 * document — and self-heals: a block found replaced by another type drops out of the index, and its
 * world-kept document with it.
 *
 * `coalesce: true` turns a collection write-behind: writes land in memory and one flush per tick
 * writes each dirty document once. It is offered only where a dirty document cannot die with its
 * target inside that window — on the world, and on entities, whose unloaded documents are parked
 * and written when the entity loads again (players are flushed as they leave instead).
 *
 * Handles and collections are classes with prototype methods: the engine runs QuickJS, where a
 * `for()` that allocated a dozen closures cost more than the property write it wrapped.
 */
import { observable, type Observable, type Unsubscribe } from '@bedrock-core/observable';
import { accepts, type Acceptor, type Conflicts, type Requirements, type StorableTarget } from './accept';
import { createDocumentStore, type DocumentSchema, type DocumentStore, type Schema } from './document';
import { fill, merge, type DeepPartial } from './merge';
import { DbBudgetError, DbTargetError } from './errors';
import { directHost, prefixed, type Capabilities, type DirectDp, type DpHost } from './host';
import { createIndexSet, type IndexSet } from './indexed';
import { createResolver, storageNamespace, type Accepted, type Classifier, type Resolution, type Resolver, type TargetKind } from './resolve';

/** What `db.collection()` takes beside the name. */
export interface CollectionOptions<T extends object, Target, R extends Requirements> {
  /** The document type, with its version, defaults and migrations: `schema<Elevator>({ version: 2 })`. */
  schema: Schema<T>;
  /** Which targets may carry a document. Anything the resolver can host when omitted. */
  accept?: Acceptor<Target>;
  /** What the host must offer; a target whose host lacks it is refused with a reason instead of silently stored elsewhere. */
  require?: R;
  /**
   * Write-behind: one dynamic-property write per dirty document per flush, for the counter bumped a
   * hundred times a tick. Refused with a reason on a block or slot, where the target can vanish
   * before the flush.
   */
  coalesce?: boolean;
}

/** One target's document: an observable over its bytes, with a validity gate. */
export interface Document<T extends object> {
  /** Whether the target can be reached and the collection accepts it right now. */
  readonly available: boolean;
  /** Why `available` is false, or `undefined`. */
  readonly reason: string | undefined;
  /** The document with its defaults filled in, `undefined` when there is none or the target cannot be reached. Treat it as immutable; change it with `patch`. */
  get(): T | undefined;
  /** Stores `doc` as it is, after the schema's `normalize`. */
  set(doc: T): void;
  /**
   * Merges `changes` into the stored document, deep: a nested object merges key by key, an array
   * replaces the one there, `undefined` deletes a key — which puts it back to its default.
   */
  patch(changes: DeepPartial<T>): void;
  /** Removes the document. Never throws: a document whose target is gone is removed where it can be. */
  delete(): void;
  /**
   * Local change events for this document; fires with the new document or `undefined` on delete,
   * and the one before it. A listener attached before the document was first read hears it load.
   *
   * `get` and `subscribe` together are `@bedrock-core/observable`'s `ReadonlyObservable`, which is
   * what lets a document be `computed` over or handed to a UI hook directly. A listener that only
   * wants the new value still takes one argument.
   */
  subscribe(listener: (doc: T | undefined, prev: T | undefined) => void): Unsubscribe;
}

/** A document reached through the index rather than a target the caller holds. */
export interface IndexedDocument<T extends object> extends Document<T> {
  readonly kind: TargetKind;
  /** The identity the index keeps: an entity id, `<dim>:<x>,<y>,<z>:<typeId>` for a block, a dimension id. */
  readonly identity: string;
}

/** What `where()` answers: whether the collection would store on a target, and with which capabilities. */
export type Where
  = | { ok: true; kind: TargetKind; caps: Capabilities }
    | { ok: false; kind: TargetKind; reason: string };

/** Typed documents keyed by target, on the host the resolver finds for each. */
export interface Collection<T extends object, Target> {
  readonly name: string;
  for(target: Target): Document<T>;
  /** The probe: whether this collection would store on `target`, and with which capabilities. */
  where(target: Target): Where;
  /** Drop what the collection remembers about a target — its cached document and subscribers. */
  forget(target: Target): void;
  /**
   * Every target known to hold a document, lazily, from the index. Take a few per tick: the
   * iterator is resumable. A target that cannot be reached right now is still yielded, with
   * `available` false — or readable when its document lives on the world. Slots are never indexed.
   */
  all(): IterableIterator<IndexedDocument<T>>;
  /**
   * The document for one indexed identity, without holding the target — what a remote caller has,
   * since a `Block` or an `Entity` cannot travel over the wire. `undefined` when the collection
   * has no such entry.
   */
  at(kind: TargetKind, identity: string): IndexedDocument<T> | undefined;
  /** How many documents the index knows of. */
  readonly size: number;
}

/**
 * How a kept target is found again for the next operation, and how an index entry becomes a target.
 * The default trusts the handle while it says it is valid and cannot locate by identity;
 * `@bedrock-core/db/minecraft` supplies one that asks the world by id and the dimension by location.
 */
export interface Locator {
  bind(target: unknown, resolution: Accepted): () => unknown;
  /** The target for an identity the index kept, or `undefined` when it is not loaded or gone. */
  fromIdentity(kind: TargetKind, identity: string): unknown;
}

function isValid(target: unknown): boolean {
  if (typeof target !== 'object' || target === null || !('isValid' in target)) {
    return true;
  }

  const valid: unknown = target.isValid;

  return typeof valid === 'function' ? Boolean(valid.call(target)) : valid !== false;
}

/** The default locator: trusts a handle while it is valid, and cannot find a target by identity. */
export const structuralLocator: Locator = {
  bind: (target): (() => unknown) => (): unknown => (isValid(target) ? target : undefined),
  fromIdentity: (): undefined => undefined,
};

/** The pieces of a block identity, `<dim>:<x>,<y>,<z>:<typeId>`. */
export function parseBlockIdentity(identity: string): { dimensionId: string; x: number; y: number; z: number; typeId: string } | undefined {
  const match = /^(.*):(-?\d+),(-?\d+),(-?\d+):(.*)$/.exec(identity);

  if (match === null) {
    return undefined;
  }

  return { dimensionId: match[1] ?? '', x: Number(match[2]), y: Number(match[3]), z: Number(match[4]), typeId: match[5] ?? '' };
}

/**
 * The host schedules writes and can stop the database when its world closes.
 * Entity hooks are only needed by coalescing collections.
 */
export interface Lifecycle {
  /** Run `flush` once, later in this tick or next — `system.run` in the engine. */
  schedule(flush: () => void): Unsubscribe;
  /**
   * The current tick. A handle re-resolves its target at most once per tick: within one tick the
   * script is the only thing running, so a target it has not itself removed is still there.
   * Without a clock every operation re-resolves.
   */
  tick?(): number;
  /** Register a synchronous final stop, including databases with only deferred index writes. */
  onShutdown?(stop: () => void): Unsubscribe;
  /** Report returning entities and targets about to leave while their properties are still accessible. */
  attach(hooks: { loaded(target: unknown): void; leaving(target: unknown): void }): Unsubscribe;
}

/** What `createDb()` takes. */
export interface DbOptions {
  /** The world: proxied documents and the indexes live on it. */
  world: DirectDp;
  /** The database namespace, shared by its documents and indexes. */
  namespace: string;
  classify?: Classifier;
  locate?: Locator;
  lifecycle?: Lifecycle;
  /** How long a parked document waits for its entity to load again before it is dropped, in milliseconds. Five minutes when omitted. */
  parkFor?: number;
  /** Where quarantine lines go. `console.warn` when omitted. */
  log?: (message: string) => void;
}

/** A set of collections over one namespace, sharing a resolver and the world. */
export interface Db {
  /** Flush pending writes and release hooks, scheduled work and subscriptions. Idempotent. */
  stop(): void;
  /**
   * Declares a collection. Throws if the name already has a live owner in this world and namespace.
   * The document type rides the schema, the target type rides the
   * acceptor — any storable target when there is none — and `require` is checked against what that
   * target type can do:
   * `db.collection('elevators', { schema: schema<Elevator>(), accept: blockTypes('papi:elevator'), require: { own: true } })`.
   */
  collection<T extends object, Target = StorableTarget, R extends Requirements = Requirements>(
    name: string,
    options: CollectionOptions<T, Target, R> & Conflicts<Target, R>,
  ): Collection<T, Target>;
  /**
   * A block at `location` in `dimensionId` of type `typeId` is gone. Drops it from every block
   * collection's index and removes a world-kept document. The block itself is air by the time the
   * engine's `onBreak` runs, which is why this takes the identity, not the block.
   */
  blockRemoved(dimensionId: string, location: { x: number; y: number; z: number }, typeId: string): void;
  /** Write every coalesced document and every dirty index chunk now — all of them, or one target's documents. */
  flush(target?: unknown): void;
  /**
   * A collection already declared under `name`, or `undefined`.
   *
   * Loosely typed on purpose: the caller is the RPC layer, which has a name off the wire and no
   * document type to go with it. Anything that knows the type holds the collection itself.
   */
  find(name: string): Collection<object, unknown> | undefined;
  readonly resolver: Resolver;
}

// ─── Internals ─────────────────────────────────────────────────────────────────

const REQUIREMENTS: readonly (keyof Requirements)[] = ['own', 'enumerable', 'readableWhenUnloaded'];

const REQUIREMENT_TEXT: Record<keyof Requirements, string> = {
  own: 'the document would live on the world, not on the target',
  enumerable: 'the host cannot list keys',
  readableWhenUnloaded: 'the document is only reachable while the target is loaded',
};

/** The one key a collection's document sits under, inside the collection's prefix. */
const DOC = 'doc';

const KINDS: readonly string[] = ['world', 'dimension', 'entity', 'block', 'slot'];

function isKind(value: string): value is TargetKind {
  return KINDS.includes(value);
}

const PARK_FOR = 5 * 60_000;

/** `coalesce` is safe where a dirty document cannot die with its target before the flush. */
const coalescable = (resolution: Accepted): boolean => resolution.host.caps.readableWhenUnloaded || resolution.kind === 'entity';

const NOTHING = (): undefined => undefined;

const NO_LISTENER = (): void => {};

type Admitted = { ok: true; resolution: Accepted } | { ok: false; kind: TargetKind; reason: string };

type State = { ok: true; resolution: Accepted } | { ok: false; reason: string };

interface Stream<T> {
  source: Observable<T | undefined>;
  listeners: number;
}

/** One cached document: as stored, and as read with defaults filled. `undefined` when there is none. */
interface Cached<T> {
  stored: T | undefined;
  doc: T | undefined;
}

interface Dirty<T> {
  doc: T;
  last: Accepted;
  find(): unknown;
}

interface Parked<T> {
  doc: T;
  until: number;
}

/** What every collection shares from its db. */
interface Shared {
  readonly subscriptions: Set<Unsubscribe>;
  assertActive(): void;
  readonly namespace: string;
  readonly resolver: Resolver;
  readonly locate: Locator;
  readonly worldHost: DpHost;
  readonly tick: (() => number) | undefined;
  readonly scheduleIndex: ((flush: () => void) => void) | undefined;
  readonly parkFor: number;
  log(message: string): void;
  attach(): void;
  scheduleFlush(): void;
}

/** Documents are cached, subscribed and indexed by identity; a slot has none, so each handle stands alone. */
function identityKey(kind: TargetKind, identity: string): string | undefined {
  return kind === 'slot' ? undefined : `${kind}:${identity}`;
}

function typeIdOfEntry(kind: TargetKind, identity: string): string {
  switch (kind) {
    case 'block':
      return parseBlockIdentity(identity)?.typeId ?? '?';
    case 'dimension':
      return identity;
    default:
      return '?';
  }
}

// ─── The handle ────────────────────────────────────────────────────────────────

class Handle<T extends object> implements Document<T> {
  /** Cache, stream and index key: `kind:identity`. Undefined for a slot, which has no identity. */
  readonly key: string | undefined;
  /** The world is one target with one document; it needs no index. */
  private readonly _indexKey: string | undefined;
  private _last: Accepted | undefined;
  private _memo: State | undefined;
  private _memoTick: number;
  private _store: DocumentStore<T> | undefined;
  private _storeFor: Accepted | undefined;
  private _local: Stream<T> | undefined;

  constructor(
    private readonly _c: CollectionImpl<T>,
    private readonly _first: Admitted,
    private _find: () => unknown,
  ) {
    this._last = _first.ok ? _first.resolution : undefined;
    this.key = this._last === undefined ? undefined : identityKey(this._last.kind, this._last.identity);
    this._indexKey = this.key !== undefined && this._last?.kind !== 'world' ? this.key : undefined;
    // `first` was resolved this very tick: the first operation need not resolve again.
    this._memoTick = _c.shared.tick === undefined ? -1 : _c.shared.tick();
    this._memo = _first.ok ? _first : undefined;
  }

  get available(): boolean {
    return this._current().ok;
  }

  get reason(): string | undefined {
    const state = this._current();

    return state.ok ? undefined : state.reason;
  }

  get(): T | undefined {
    const state = this._current();

    return state.ok ? this._read(state.resolution).doc : undefined;
  }

  set(doc: T): void {
    this._write(this._reachable(), this._c.normalize(doc));
  }

  patch(changes: DeepPartial<T>): void {
    const resolution = this._reachable();
    const stored: unknown = this._read(resolution).stored;
    // Both are JSON objects; `merge` is untyped because the document type is the caller's contract.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    const merged = merge(stored as Record<string, unknown> | undefined, changes) as T;

    this._write(resolution, this._c.normalize(merged));
  }

  delete(): void {
    const state = this._current();
    const resolution = state.ok ? state.resolution : this._last;

    if (resolution === undefined) {
      return;
    }

    const c = this._c;

    if (this.key !== undefined) {
      c.dirty.delete(this.key);
      c.parked.delete(this.key);
    }

    if (state.ok || resolution.host.caps.readableWhenUnloaded) {
      try {
        this._storeOf(resolution).remove(DOC);
      } catch {
        this._memo = undefined;
      }
    }

    if (this.key !== undefined) {
      c.cache.delete(this.key);
    }

    if (this._indexKey !== undefined) {
      c.index.remove(this._indexKey);
    }

    this._notify(undefined);
  }

  subscribe(listener: (doc: T | undefined, prev: T | undefined) => void): Unsubscribe {
    this._c.shared.assertActive();

    if (!this._first.ok) {
      return NO_LISTENER;
    }

    const c = this._c;
    const key = this.key;
    const entry = key === undefined
      ? (this._local ??= { source: observable<T | undefined>(undefined, { label: `${c.name}/slot` }), listeners: 0 })
      : c.stream(key, c.cache.get(key)?.doc);
    const release = entry.source.subscribe(listener);
    let released = false;

    entry.listeners++;

    const stop = (): void => {
      if (released) {
        return;
      }

      released = true;
      release();
      c.shared.subscriptions.delete(stop);
      entry.listeners--;

      if (entry.listeners === 0 && key !== undefined && c.streams.get(key) === entry) {
        c.streams.delete(key);
      }
    };

    c.shared.subscriptions.add(stop);

    return stop;
  }

  private _current(): State {
    this._c.shared.assertActive();
    const tick = this._c.shared.tick;

    if (tick === undefined) {
      return this._resolveNow();
    }

    const now = tick();

    if (this._memo !== undefined && this._memoTick === now) {
      return this._memo;
    }

    this._memo = this._resolveNow();
    this._memoTick = now;

    return this._memo;
  }

  private _resolveNow(): State {
    const found = this._find();
    const last = this._last;

    if (found === undefined) {
      // A world property keyed by identity needs no loaded target.
      if (last !== undefined && last.host.caps.readableWhenUnloaded) {
        return { ok: true, resolution: last };
      }

      return { ok: false, reason: this._first.ok ? 'the target is not loaded or no longer exists' : this._first.reason };
    }

    const admitted = this._c.admit(this._c.shared.resolver.resolve(found));

    if (!admitted.ok) {
      return { ok: false, reason: admitted.reason };
    }

    if (last === undefined || admitted.resolution.identity !== last.identity) {
      this._find = this._c.shared.locate.bind(found, admitted.resolution);
    }

    this._last = admitted.resolution;

    return admitted;
  }

  private _reachable(): Accepted {
    const state = this._current();

    if (!state.ok) {
      throw new DbTargetError(this._c.name, state.reason);
    }

    return state.resolution;
  }

  /** The store for a resolution, kept while the resolution object is the same one. */
  private _storeOf(resolution: Accepted): DocumentStore<T> {
    if (this._store === undefined || this._storeFor !== resolution) {
      this._store = this._c.storeFor(resolution);
      this._storeFor = resolution;
    }

    return this._store;
  }

  private _notify(doc: T | undefined): void {
    (this.key === undefined ? this._local : this._c.streams.get(this.key))?.source.set(doc);
  }

  private _read(resolution: Accepted): Cached<T> {
    const c = this._c;
    const key = this.key;
    const cached = key === undefined ? undefined : c.cache.get(key);

    if (cached !== undefined) {
      return cached;
    }

    const stored = this._storeOf(resolution).read(DOC);
    const entry: Cached<T> = { stored, doc: c.fill(stored) };

    if (key !== undefined) {
      c.cache.set(key, entry);
      // A subscriber attached before the first read has been holding `undefined`; the load is
      // the change it was waiting for.
      c.streams.get(key)?.source.set(entry.doc);
    }

    return entry;
  }

  /** Stores `stored` as it is; what subscribers and peers see is it with defaults filled. */
  private _write(resolution: Accepted, stored: T): void {
    const c = this._c;
    const key = this.key;

    if (c.coalesce && key !== undefined) {
      c.dirty.set(key, { doc: stored, last: resolution, find: (): unknown => this._find() });
      c.shared.scheduleFlush();
    } else {
      // An engine throw on a target the memo still trusted — removed by this very script this
      // tick — becomes ours.
      try {
        this._storeOf(resolution).write(DOC, stored);
      } catch (error) {
        this._memo = undefined;

        if (error instanceof DbBudgetError) {
          throw error;
        }

        throw new DbTargetError(c.name, `the target is gone: ${String(error)}`);
      }
    }

    const doc = c.fill(stored);

    if (key !== undefined) {
      c.cache.set(key, { stored, doc });
    }

    if (this._indexKey !== undefined) {
      c.index.add(this._indexKey);
    }

    this._notify(doc);
  }
}

class IndexedHandle<T extends object> extends Handle<T> implements IndexedDocument<T> {
  constructor(c: CollectionImpl<T>, first: Admitted, find: () => unknown, readonly kind: TargetKind, readonly identity: string) {
    super(c, first, find);
  }
}

// ─── The collection ────────────────────────────────────────────────────────────

class CollectionImpl<T extends object> implements Collection<T, unknown> {
  readonly coalesce: boolean;
  readonly cache = new Map<string, Cached<T>>();
  readonly streams = new Map<string, Stream<T>>();
  readonly dirty = new Map<string, Dirty<T>>();
  readonly parked = new Map<string, Parked<T>>();
  readonly index: IndexSet;
  readonly kinds: readonly TargetKind[] | undefined;
  private readonly _acceptor: Acceptor<unknown> | undefined;
  private readonly _require: Requirements | undefined;
  private readonly _schema: DocumentSchema<T>;
  private readonly _accepted = new Map<string, boolean>();

  constructor(readonly shared: Shared, readonly name: string, options: CollectionOptions<T, unknown, Requirements>) {
    this._acceptor = options.accept;
    this._require = options.require;
    this._schema = options.schema;
    this.coalesce = options.coalesce === true;
    this.kinds = options.accept?.kinds;
    this.index = createIndexSet(prefixed(shared.worldHost, `core-db:${shared.namespace}:index:${name}:`), { schedule: shared.scheduleIndex });

    if (this.coalesce) {
      shared.attach();
    }
  }

  get size(): number {
    this.shared.assertActive();

    return this.index.size;
  }

  for(target: unknown): Document<T> {
    this.shared.assertActive();

    const first = this.admit(this.shared.resolver.resolve(target));

    return new Handle(this, first, first.ok ? this.shared.locate.bind(target, first.resolution) : NOTHING);
  }

  where(target: unknown): Where {
    this.shared.assertActive();

    const admitted = this.admit(this.shared.resolver.resolve(target));

    return admitted.ok
      ? { ok: true, kind: admitted.resolution.kind, caps: admitted.resolution.host.caps }
      : admitted;
  }

  forget(target: unknown): void {
    this.shared.assertActive();

    const resolution = this.shared.resolver.resolve(target);
    const key = resolution.ok ? identityKey(resolution.kind, resolution.identity) : undefined;

    if (key === undefined) {
      return;
    }

    this.cache.delete(key);
    this.streams.delete(key);
  }

  * all(): IterableIterator<IndexedDocument<T>> {
    this.shared.assertActive();

    for (const entry of [...this.index.entries()]) {
      const at = entry.indexOf(':');
      const kind = entry.slice(0, at);
      const identity = entry.slice(at + 1);

      if (!isKind(kind)) {
        this.index.remove(entry);
        continue;
      }

      const doc = this._handleForEntry(kind, identity);

      if (doc !== undefined) {
        yield doc;
      }
    }
  }

  at(kind: TargetKind, identity: string): IndexedDocument<T> | undefined {
    this.shared.assertActive();

    return this._handleForEntry(kind, identity);
  }

  admit(resolution: Resolution): Admitted {
    if (!resolution.ok) {
      return { ok: false, kind: resolution.kind, reason: resolution.reason };
    }

    if (this._acceptor !== undefined) {
      let pass = this._accepted.get(resolution.typeKey);

      if (pass === undefined) {
        pass = accepts(this._acceptor, resolution.typeId, resolution.kind);
        this._accepted.set(resolution.typeKey, pass);
      }

      if (!pass) {
        return { ok: false, kind: resolution.kind, reason: `${resolution.typeId} is not accepted by '${this.name}'` };
      }
    }

    if (this._require !== undefined) {
      for (const requirement of REQUIREMENTS) {
        if (this._require[requirement] === true && !resolution.host.caps[requirement]) {
          return { ok: false, kind: resolution.kind, reason: `require.${requirement}: ${REQUIREMENT_TEXT[requirement]}` };
        }
      }
    }

    if (this.coalesce && !coalescable(resolution)) {
      return { ok: false, kind: resolution.kind, reason: `coalesce: a ${resolution.kind} document could die with its target before the flush` };
    }

    return { ok: true, resolution };
  }

  storeFor(resolution: Accepted): DocumentStore<T> {
    const { version, migrate } = this._schema;

    return createDocumentStore<T>(prefixed(resolution.host, resolution.prefixFor(this.name)), { version, migrate, collection: this.name, log: this.shared.log });
  }

  /** `stored` with the schema's defaults filled in, at every depth. */
  fill(stored: T | undefined): T | undefined {
    const defaults: unknown = this._schema.defaults;

    if (stored === undefined || defaults === undefined) {
      return stored;
    }

    // Both are JSON objects; `fill` is untyped because the document type is the caller's contract.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    return fill(defaults as Record<string, unknown>, stored as Record<string, unknown>) as T;
  }

  /** What the schema's `normalize` makes of a document about to be stored. */
  normalize(doc: T): T {
    const normalize = this._schema.normalize;

    return normalize === undefined ? doc : normalize(doc);
  }

  stream(key: string, initial: T | undefined): Stream<T> {
    let entry = this.streams.get(key);

    if (entry === undefined) {
      entry = { source: observable<T | undefined>(initial, { label: `${this.name}/${key}` }), listeners: 0 };
      this.streams.set(key, entry);
    }

    return entry;
  }

  /** A block or entity is gone for good, by identity. */
  removed(kind: TargetKind, typeId: string, identity: string): void {
    const key = identityKey(kind, identity);

    if (key !== undefined && this.index.has(key)) {
      this._dropIdentity(key, this.shared.resolver.absent(kind, typeId, identity));
    }
  }

  /** Write the dirty documents — all, or one key — parking those whose entity is away; then the index. */
  flush(only?: string): void {
    if (only === undefined) {
      for (const [key, entry] of [...this.dirty]) { this._flushOne(key, entry); }
    } else {
      const entry = this.dirty.get(only);

      if (entry !== undefined) { this._flushOne(only, entry); }
    }

    this.index.flush();
  }

  private _flushOne(key: string, entry: Dirty<T>): void {
    const resolution = this._flushTarget(entry);

    if (resolution === undefined) {
      this.parked.set(key, { doc: entry.doc, until: Date.now() + this.shared.parkFor });
    } else {
      this.storeFor(resolution).write(DOC, entry.doc);
    }

    this.dirty.delete(key);
  }

  /** An entity came back: write its parked document, and drop parked documents past their time. */
  loaded(target: unknown): void {
    if (this.parked.size === 0) {
      return;
    }

    const now = Date.now();

    for (const [key, entry] of [...this.parked]) {
      if (entry.until <= now) {
        this.parked.delete(key);
        this.shared.log(`[db] ${this.name}: dropped a document parked for '${key}' — its target did not load again in time`);
      }
    }

    const resolution = this.shared.resolver.resolve(target);

    if (!resolution.ok) {
      return;
    }

    const key = identityKey(resolution.kind, resolution.identity);
    const waiting = key === undefined ? undefined : this.parked.get(key);

    if (key === undefined || waiting === undefined) {
      return;
    }

    this.parked.delete(key);
    this.storeFor(resolution).write(DOC, waiting.doc);
  }

  /** Where a dirty document goes now: its target found again, or the world when the document lives there. */
  private _flushTarget(entry: Dirty<T>): Accepted | undefined {
    const found = entry.find();

    if (found === undefined) {
      return entry.last.host.caps.readableWhenUnloaded ? entry.last : undefined;
    }

    const resolved = this.shared.resolver.resolve(found);

    return resolved.ok && resolved.identity === entry.last.identity ? resolved : undefined;
  }

  /** The identity is gone for good: forget it, tell subscribers, and remove a world-kept document. */
  private _dropIdentity(key: string, resolution: Accepted | undefined): void {
    if (resolution !== undefined && resolution.host.caps.readableWhenUnloaded) {
      this.storeFor(resolution).remove(DOC);
    }

    this.cache.delete(key);
    this.streams.get(key)?.source.set(undefined);
    this.streams.delete(key);
    this.index.remove(key);
  }

  /** A handle for an index entry: the located target when it is at hand, else the world-kept document, else nothing reachable. */
  private _handleForEntry(kind: TargetKind, identity: string): IndexedDocument<T> | undefined {
    const key = `${kind}:${identity}`;
    const located = this.shared.locate.fromIdentity(kind, identity);

    if (located !== undefined) {
      const resolved = this.shared.resolver.resolve(located);

      // The index said one thing, the world holds another: a block of another type now stands
      // there (the identity carries the type). Whatever was kept for the old one is gone or orphaned.
      if (resolved.ok && resolved.identity !== identity) {
        this._dropIdentity(key, this.shared.resolver.absent(kind, typeIdOfEntry(kind, identity), identity));

        return undefined;
      }

      const first = this.admit(resolved);

      return new IndexedHandle(this, first, first.ok ? this.shared.locate.bind(located, first.resolution) : NOTHING, kind, identity);
    }

    const absent = this.shared.resolver.absent(kind, typeIdOfEntry(kind, identity), identity);
    const first: Admitted = absent === undefined
      ? { ok: false, kind, reason: 'the target is not loaded or no longer exists' }
      : this.admit(absent);

    return new IndexedHandle(this, first, NOTHING, kind, identity);
  }
}

// ─── The db ────────────────────────────────────────────────────────────────────

/** Independent database lifetimes can share a namespace, but each collection owns one cache and index. */
const liveCollections = new WeakMap<DirectDp, Set<string>>();

/** A db over any world with the six-method ABI; `@bedrock-core/db/minecraft` wires the engine's. */
export function createDb(options: DbOptions): Db {
  const { world, namespace } = options;
  const names = liveCollections.get(world) ?? new Set<string>();
  const ownershipKey = (name: string): string => JSON.stringify([namespace, name]);
  const resolver = createResolver({ world, namespace, classify: options.classify });
  const collections: CollectionImpl<object>[] = [];
  const lifecycle = options.lifecycle;
  let attached = false;
  let flushScheduled = false;
  let stopped = false;
  let releaseHooks: Unsubscribe | undefined;
  let releaseShutdown: Unsubscribe | undefined;
  const pending = new Set<Unsubscribe>();
  const subscriptions = new Set<Unsubscribe>();

  liveCollections.set(world, names);

  const assertActive = (): void => {
    if (stopped) { throw new Error('[db] database is stopped'); }
  };

  const schedule = (flush: () => void): void => {
    if (stopped) { return; }

    if (lifecycle === undefined) {
      flush();

      return;
    }

    const task: { cancel?: Unsubscribe; finished: boolean } = { finished: false };

    task.cancel = lifecycle.schedule(() => {
      task.finished = true;

      if (task.cancel !== undefined) { pending.delete(task.cancel); }

      if (!stopped) { flush(); }
    });

    if (!task.finished) { pending.add(task.cancel); }
  };

  const keyOf = (target: unknown): string | undefined => {
    const resolution = resolver.resolve(target);

    return resolution.ok ? identityKey(resolution.kind, resolution.identity) : undefined;
  };

  const flushAll = (key?: string): void => {
    if (key === undefined) { flushScheduled = false; }

    for (const collection of collections) {
      collection.flush(key);
    }
  };

  const shared: Shared = {
    subscriptions,
    assertActive,
    namespace: storageNamespace(namespace),
    resolver,
    locate: options.locate ?? structuralLocator,
    worldHost: directHost(world, { readableWhenUnloaded: true }),
    tick: lifecycle?.tick?.bind(lifecycle),
    scheduleIndex: lifecycle === undefined ? undefined : schedule,
    parkFor: options.parkFor ?? PARK_FOR,

    log: options.log ?? ((message: string): void => {
      console.warn(message);
    }),

    /** The first coalescing collection wires the engine hooks; a db without one never does. */
    attach: (): void => {
      if (attached) {
        return;
      }

      assertActive();
      releaseHooks = lifecycle?.attach({
        loaded: (target): void => {
          if (stopped) { return; }

          for (const collection of collections) {
            collection.loaded(target);
          }
        },
        leaving: (target): void => {
          if (stopped || !flushScheduled) { return; }

          const key = keyOf(target);

          if (key === undefined) { return; }

          for (const collection of collections) {
            if (collection.dirty.has(key)) { collection.flush(key); }
          }
        },
      });
      attached = true;
    },

    scheduleFlush: (): void => {
      if (flushScheduled) {
        return;
      }

      flushScheduled = true;

      if (lifecycle === undefined) {
        flushAll();
      } else {
        schedule(() => flushAll());
      }
    },
  };

  const db: Db = {
    resolver,

    stop(): void {
      if (stopped) { return; }

      stopped = true;
      const failures: unknown[] = [];

      const release = (callback: () => void): void => {
        try { callback(); } catch (error) { failures.push(error); }
      };

      if (releaseShutdown !== undefined) { release(releaseShutdown); }

      releaseShutdown = undefined;

      if (releaseHooks !== undefined) { release(releaseHooks); }

      releaseHooks = undefined;

      for (const cancel of pending) { release(cancel); }

      pending.clear();

      for (const unsubscribe of [...subscriptions]) { release(unsubscribe); }

      subscriptions.clear();

      for (const collection of collections) { release(() => collection.flush()); }

      for (const collection of collections) { names.delete(ownershipKey(collection.name)); }

      if (failures.length > 0) { throw new AggregateError(failures, 'database cleanup failed'); }
    },

    collection<T extends object, Target, R extends Requirements>(name: string, collectionOptions: CollectionOptions<T, Target, R>): Collection<T, Target> {
      assertActive();
      const key = ownershipKey(name);

      if (names.has(key)) {
        throw new Error(`[db] Namespace '${namespace}' already has an active collection '${name}'. Reuse the collection or stop its owner first.`);
      }

      names.add(key);

      try {
        // The acceptor's brand is compile-time only; at runtime every collection handles `unknown`.
        const impl = new CollectionImpl<T>(shared, name, collectionOptions as CollectionOptions<T, unknown, Requirements>); // eslint-disable-line @typescript-eslint/no-unsafe-type-assertion

        collections.push(impl as unknown as CollectionImpl<object>); // eslint-disable-line @typescript-eslint/no-unsafe-type-assertion

        return impl;
      } catch (error) {
        names.delete(key);
        throw error;
      }
    },

    flush: (target): void => {
      assertActive();
      flushAll(target === undefined ? undefined : keyOf(target));
    },

    find: (name): Collection<object, unknown> | undefined => {
      assertActive();

      return collections.find(collection => collection.name === name);
    },

    blockRemoved: (dimensionId, location, typeId): void => {
      if (stopped) { return; }

      const identity = `${dimensionId}:${location.x},${location.y},${location.z}:${typeId}`;

      for (const collection of collections) {
        if (collection.kinds === undefined || collection.kinds.includes('block')) {
          collection.removed('block', typeId, identity);
        }
      }
    },
  };

  releaseShutdown = lifecycle?.onShutdown?.(db.stop);

  return db;
}
