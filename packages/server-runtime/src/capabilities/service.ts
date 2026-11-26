import { observable, type ReadonlyObservable } from '@bedrock-core/observable';
import { system } from '@minecraft/server';
import { isRecord } from '../guards';
import type { CapabilityRegistry } from './registry';
import type {
  Capability, CapabilityAssignment, CapabilityAuthority, CapabilityCommandId, CapabilityContext,
  CapabilityPeer, CapabilityProvider, CapabilityRequestOptions, CapabilitySpec, CapabilityView,
} from './types';
import { CapabilityCommandRejected, checkpoint, LocalCapabilityExecution, type CapabilityCheckpoint } from './execution';
import { assignment, authority, copy, directory, instanceKey, peer, positive, same, samePeer, text, type Directory, type Offer } from './wire';

type Bundle = CapabilityCheckpoint;
interface Session<C, P, S, R> {
  assignment: CapabilityAssignment;
  context: CapabilityContext;
  worker: LocalCapabilityExecution<C, P, S, R>;
  phase: 'prepared' | 'active' | 'frozen' | 'fault';
  tail: Promise<void>;
  pending: number;
  lastPublish: number;
  lastTick: number;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i;

/** The service state machine. The library owns simulation steps and checkpoint semantics. */
export class CapabilityHandle<C, P, S, R> implements Capability<C, P, S, R> {
  readonly key: string;
  readonly offer: Offer | undefined;
  readonly coordinator: ReadonlyObservable<CapabilityAuthority | undefined>;
  readonly providers: ReadonlyObservable<readonly CapabilityProvider[]>;
  readonly assignments: ReadonlyObservable<readonly CapabilityAssignment[]>;
  readonly recoverable: ReadonlyObservable<readonly CapabilityAssignment[]>;
  readonly status: ReadonlyObservable<'discovering' | 'unavailable' | 'ready' | 'stopped'>;
  readonly failure: ReadonlyObservable<string | undefined>;
  private readonly _coordinator = observable<CapabilityAuthority | undefined>(undefined, { equals: same });
  private readonly _providers = observable<readonly CapabilityProvider[]>([], { equals: same });
  private readonly _assignments = observable<readonly CapabilityAssignment[]>([], { equals: same });
  private readonly _recoverable = observable<readonly CapabilityAssignment[]>([], { equals: same });
  private readonly _status = observable<'discovering' | 'unavailable' | 'ready' | 'stopped'>('discovering');
  private readonly _failure = observable<string | undefined>(undefined);
  private readonly _revision = observable(0);
  private readonly _sessions = new Map<string, Session<C, P, S, R>>();
  private readonly _preparing = new Map<string, { assignment: CapabilityAssignment; ready: Promise<boolean> }>();
  private readonly _limits: Required<NonNullable<CapabilitySpec<C, P, S, R>['limits']>>;
  private _signature = '';
  private _changedAt = system.currentTick;
  private _directory: Directory | undefined;
  private _own: Directory | undefined;
  private _tail: Promise<void> = Promise.resolve();
  private _pending = 0;
  private _sequence = 0;
  private _stopped = false;
  private _starting = false;

  constructor(private readonly _registry: CapabilityRegistry, private readonly _spec: CapabilitySpec<C, P, S, R>) {
    if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(_spec.id) || !text(_spec.id) || !positive(_spec.contract) || !text(_spec.profile)) { throw new Error('invalid capability identity'); }

    if (_spec.implementation !== undefined && !VERSION.test(_spec.implementation)) { throw new Error('invalid capability implementation version'); }

    if (_spec.worker && !_spec.implementation) { throw new Error('a worker requires an implementation version'); }

    if (_spec.implementation && !_spec.worker) { throw new Error('a provider requires a local worker'); }

    if ('backend' in _spec) { throw new Error('capabilities execute in game through the elected addon'); }

    if (!Number.isSafeInteger(_spec.settleTicks ?? 10) || (_spec.settleTicks ?? 10) < 0) { throw new Error('invalid capability settleTicks'); }

    if (Object.values(_spec.accept).length !== 4 || Object.values(_spec.accept).some(guard => typeof guard !== 'function')) { throw new Error('capability requires four wire guards'); }

    this._limits = { maxUnits: 32, maxPending: 32, maxClients: 32, historySize: 128, maxPayloadBytes: 32768, publishEveryTicks: 4, ..._spec.limits };

    for (const [name, value] of Object.entries(this._limits)) {
      if (!positive(value) || value > (name === 'maxPayloadBytes' ? 262144 : 1024)) { throw new Error(`invalid capability limit '${name}'`); }
    }

    this.key = `${encodeURIComponent(_spec.id)}@${_spec.contract}:${encodeURIComponent(_spec.profile)}`;
    this.offer = { key: this.key, implementation: _spec.implementation ?? '0.0.0', capacity: _spec.implementation ? this._limits.maxUnits : 0, provider: _spec.implementation !== undefined };
    this.coordinator = this._coordinator;
    this.providers = this._providers;
    this.assignments = this._assignments;
    this.recoverable = this._recoverable;
    this.status = this._status;
    this.failure = this._failure;
  }

  get isCoordinator(): boolean { return !this._stopped && samePeer(this._directory?.authority, this._registry.self) && this._directory !== undefined; }

  commandId(): CapabilityCommandId { return { client: { ...this._registry.self }, sequence: ++this._sequence }; }

  async request(unit: string, command: C, options: CapabilityRequestOptions = {}): Promise<R> {
    this._unitName(unit);

    if (!this._spec.accept.command(command)) { throw new Error('invalid capability command'); }

    const token = this._directory?.assignments.find(item => item.unit === unit);

    if (!token) { throw new Error('capability unit is unavailable or paused'); }

    const message = this._copy({ op: 'command', assignment: token, command, id: options.id ?? this.commandId() });
    const result = await this._registry.call(token.worker, this.key, message, options.timeoutTicks);

    if (!same(token, this._directory?.assignments.find(item => item.unit === unit))) { throw new Error('capability result belongs to a retired assignment'); }

    if (!this._spec.accept.result(result)) { throw new Error('invalid capability result'); }

    return this._copy(result);
  }

  state(unit: string): ReadonlyObservable<CapabilityView<S> | undefined> {
    this._unitName(unit);

    const read = (): CapabilityView<S> | undefined => {
      const token = this._directory?.assignments.find(item => item.unit === unit);

      if (!token) { return undefined; }

      const value = this._registry.node.state.get(token.worker.addon, this._stateKey(token));

      if (!isRecord(value) || !same(value.assignment, token) || typeof value.paused !== 'boolean' || !this._spec.accept.snapshot(value.snapshot)) { return undefined; }

      try { return this._copy({ assignment: token, paused: value.paused, snapshot: value.snapshot }); } catch { return undefined; }
    };

    return {
      get: read,
      subscribe: (listener): (() => void) => {
        let previous = read();

        return this._revision.subscribe(() => {
          const next = read();

          if (!same(next, previous)) {
            const old = previous;

            previous = next; listener(next, old);
          }
        });
      },
    };
  }

  async create(unit: string, checkpoint?: P): Promise<CapabilityAssignment> {
    this._unitName(unit);
    const result = await this._route({ op: 'create', unit, ...(checkpoint === undefined ? {} : { checkpoint }) });

    if (!assignment(result)) { throw new Error('invalid capability assignment reply'); }

    return this._copy(result);
  }

  async close(unit: string): Promise<void> { await this._route({ op: 'close', unit }); }

  async recover(unit: string, policy: 'adopt' | 'rebuild' | 'drop', checkpoint?: P): Promise<CapabilityAssignment | undefined> {
    this._requireCoordinator();
    const result = await this._route({ op: 'recover', unit, policy, ...(checkpoint === undefined ? {} : { checkpoint }) });

    if (result === null) { return undefined; }

    if (!assignment(result)) { throw new Error('invalid capability recovery reply'); }

    return this._copy(result);
  }

  refresh(): void {
    if (this._stopped) { return; }

    const providers = this._registry.providers(this.key);
    const winner = providers[0];
    const signature = JSON.stringify(winner) ?? '';

    this._providers.set(providers);

    if (signature !== this._signature) { this._signature = signature; this._changedAt = system.currentTick; }

    const settled = system.currentTick - this._changedAt >= (this._spec.settleTicks ?? 10);
    let selected: Directory | undefined;

    if (winner && settled) {
      if (samePeer(winner, this._registry.self) && (!this._own || !samePeer(this._directory?.authority, winner))) {
        if (!this._starting) {
          this._starting = true;
          void this._startLeadership(signature).catch((error) => { this._failure.set(String(error)); }).finally(() => { this._starting = false; });
        }
      }

      const value = this._registry.node.state.get(winner.addon, this._registry.directoryKey(this.key, winner));

      if (directory(value) && samePeer(value.authority, winner) && value.assignments.every(token => same(token.coordinator, value.authority))) {
        try { selected = this._copy(value); } catch { /* An oversized directory is not usable authority. */ }
      }
    }

    this._directory = selected;
    this._coordinator.set(selected ? this._copy(selected.authority) : undefined);
    this._assignments.set(this._copy(selected?.assignments ?? []));
    this._recoverable.set(this._copy(selected?.recoverable ?? []));
    this._status.set(!winner ? 'unavailable' : selected ? 'ready' : 'discovering');

    if (this.isCoordinator && this._own) {
      const lost = this._own.assignments.filter(token => !this._workerAvailable(token.worker));

      if (lost.length) {
        this._own.assignments = this._own.assignments.filter(token => !lost.includes(token));
        this._own.recoverable.push(...lost);
        this._publishDirectory();
      }
    }

    for (const session of this._sessions.values()) {
      const current = selected?.assignments.find(token => token.unit === session.assignment.unit);

      if (same(current, session.assignment) && session.phase === 'prepared') {
        session.phase = 'active';

        try { this._publishSession(session); } catch (error) { this._fault(session, error); }
      } else if (!same(current, session.assignment) && session.phase === 'active') { session.phase = 'frozen'; }
    }

    this._revision.set(value => value + 1);
  }

  tasks(): { key: string; run(): void }[] {
    return [...this._sessions.values()].filter(session => this._active(session) && session.pending === 0).map(session => ({ key: JSON.stringify([this.key, session.assignment.unit]), run: (): void => {
      if (!this._active(session) || session.pending > 0) { return; }

      const publish = (): void => {
        if (this._active(session) && system.currentTick - session.lastPublish >= this._limits.publishEveryTicks) { this._publishSession(session); }
      };

      try {
        const tick = system.currentTick;

        session.worker.tick({ tick, elapsedTicks: Math.max(1, tick - session.lastTick) });

        session.lastTick = tick;

        publish();
      } catch (error) { this._fault(session, error); }
    } }));
  }

  async receive(raw: Record<string, unknown>, sender: CapabilityPeer): Promise<unknown> {
    const message = this._copy(raw);

    if (this._stopped) { throw new Error('capability is stopped'); }

    if (message.op === 'inventory') { return this._registry.history(this.key)[0] ?? null; }

    if (message.op === 'command') { return await this._command(message, sender); }

    if (['prepare', 'freeze', 'release'].includes(String(message.op))) {
      if (!authority(message.authority) || !same(message.authority, this._directory?.authority) || !samePeer(sender, message.authority)) { throw new Error('stale capability coordinator'); }

      if (!assignment(message.assignment) || !samePeer(message.assignment.worker, this._registry.self)) { throw new Error('incorrect capability worker'); }

      const token = message.assignment;
      const session = this._sessions.get(token.unit);

      if (message.op === 'prepare') { return await this._prepare(token, message.bundle); }

      if (!session || !same(session.assignment, token)) { throw new Error('retired capability assignment'); }

      session.phase = 'frozen';
      await session.tail;

      if (message.op === 'release') {
        await this._dispose(session);

        return true;
      }

      if (message.exportCheckpoint === false) { return null; }

      const bundle = this._bundle(this._fitBundle(await session.worker.freeze()));

      this._publishSession(session);

      return bundle;
    }

    if (!text(message.unit)) { throw new Error('invalid capability unit'); }

    if ((message.op === 'create' || message.op === 'close') && this._spec.authorize?.(message.op, message.unit, sender) === false) { throw new Error('capability operation denied'); }

    if (message.op === 'recover' && !samePeer(sender, this._registry.self)) { throw new Error('only the coordinator may recover units'); }

    return await this._serial(async () => {
      const current = this._requireCoordinator();

      if (!same(message.authority, current)) { throw new Error('retired capability control request'); }

      return await this._control(message, current);
    });
  }

  stop(): void {
    if (this._stopped) { return; }

    this._stopped = true;
    this._directory = undefined;

    for (const session of [...this._sessions.values()]) { void this._dispose(session); }

    this._coordinator.set(undefined);
    this._assignments.set([]);
    this._recoverable.set([]);
    this._status.set('stopped');
    this._revision.set(value => value + 1);
    this._registry.remove(this.key);
  }

  private async _route(message: Record<string, unknown>): Promise<unknown> {
    const current = this._directory?.authority;

    if (!current || this._stopped) { throw new Error('capability coordinator is unavailable'); }

    return await this._registry.call(current, this.key, this._copy({ ...message, authority: current }));
  }

  private async _startLeadership(signature: string): Promise<void> {
    // A late joiner's mirror may still be receiving snapshots. Ask live implementations for
    // their retained inventory before making an empty directory authoritative.
    const targets = this._registry.surveyTargets(this.key);
    const remote = await Promise.all(targets.filter(candidate => !samePeer(candidate, this._registry.self))
      .map(async (candidate): Promise<unknown> => {
        try { return await this._registry.call(candidate, this.key, { op: 'inventory' }); } catch (error) {
          const message = error instanceof Error ? error.message : String(error);

          if (message === 'capability is not declared' || message.startsWith('unknown method \'core:capability/2\'')) { return null; }

          throw error;
        }
      }));

    if (this._stopped || this._signature !== signature || !same(targets, this._registry.surveyTargets(this.key))) { return; }

    const history = [...this._registry.history(this.key), ...remote.filter(directory)]
      .sort((a, b) => b.authority.term - a.authority.term || (a.authority.addon < b.authority.addon ? -1 : 1));
    const latest = history[0];
    const inventory = latest ? [...latest.assignments, ...latest.recoverable] : [];
    const term = (latest?.authority.term ?? 0) + 1;

    if (inventory.length > this._limits.maxUnits || !positive(term)) { throw new Error('capability inventory exceeds configured limits'); }

    this._own = { authority: { ...this._registry.self, term }, sequence: 0, assignments: [], recoverable: this._copy(inventory) };
    this._publishDirectory();
  }

  private _requireCoordinator(): CapabilityAuthority {
    const current = this._directory?.authority;

    if (!current || !this.isCoordinator) { throw new Error('this addon is not the capability coordinator'); }

    return current;
  }

  private async _control(message: Record<string, unknown>, current: CapabilityAuthority): Promise<unknown> {
    const unit = String(message.unit);
    const own = this._own!;
    const existing = own.assignments.find(token => token.unit === unit);
    const previous = existing ?? own.recoverable.find(token => token.unit === unit);

    if ('worker' in message) { throw new Error('capability execution belongs to the elected provider'); }

    if (message.op === 'create' && existing) { return existing; }

    if (message.op === 'create' && previous) { throw new Error('unit requires an explicit recovery policy'); }

    if (message.op !== 'create' && !previous) { throw new Error('capability unit does not exist'); }

    if (message.op === 'recover' && existing) {
      const session = this._sessions.get(unit);

      if (!session || !same(session.assignment, existing) || session.phase !== 'fault') { throw new Error('unit is active'); }
    }

    if (!['create', 'recover', 'close'].includes(String(message.op))) { throw new Error('unknown capability operation'); }

    if (message.op === 'recover' && !['adopt', 'rebuild', 'drop'].includes(String(message.policy))) { throw new Error('invalid capability recovery policy'); }

    let bundle: Bundle = { hasCheckpoint: 'checkpoint' in message, checkpoint: message.checkpoint ?? null, clients: [], results: [] };

    this._bundle(bundle);

    if (!previous && own.assignments.length + own.recoverable.length >= this._limits.maxUnits) { throw new Error('capability unit limit exceeded'); }

    const dropping = message.op === 'close' || (message.op === 'recover' && message.policy === 'drop');
    const target = dropping ? undefined : this._target(previous);
    const next: CapabilityAssignment | undefined = target ? { unit, coordinator: current, worker: { addon: target.addon, incarnation: target.incarnation }, generation: own.sequence + 1 } : undefined;

    if (next) {
      if (!positive(next.generation)) { throw new Error('capability generation limit exceeded'); }

      this._copy({ ...own, sequence: next.generation, assignments: [...own.assignments.filter(token => token.unit !== unit), next], recoverable: own.recoverable.filter(token => token.unit !== unit) });
    }

    if (previous) {
      own.assignments = own.assignments.filter(token => token.unit !== unit);
      own.recoverable = [...own.recoverable.filter(token => token.unit !== unit), previous];
      this._publishDirectory();

      if (this._workerAvailable(previous.worker)) {
        const exportCheckpoint = message.op === 'recover' && message.policy === 'adopt';
        const frozen = await this._registry.call(previous.worker, this.key, { op: 'freeze', authority: current, assignment: previous, exportCheckpoint });

        this._assertTerm(current);

        if (exportCheckpoint) { bundle = this._bundle(frozen); }
      } else if (message.op !== 'recover' || message.policy === 'adopt') { throw new Error('owner is unavailable; choose rebuild or drop explicitly'); }
    }

    if (dropping) {
      if (previous && this._workerAvailable(previous.worker)) { await this._registry.call(previous.worker, this.key, { op: 'release', authority: current, assignment: previous }); }

      this._assertTerm(current);
      own.recoverable = own.recoverable.filter(token => token.unit !== unit);
      this._publishDirectory();

      return null;
    }

    if (!next) { throw new Error('capability target is unavailable'); }

    own.sequence = next.generation;

    try {
      bundle = this._fitBundle(bundle, value => ({ capability: this.key, sender: this._registry.self, op: 'prepare', authority: current, assignment: next, bundle: value }));
      await this._registry.call(next.worker, this.key, { op: 'prepare', authority: current, assignment: next, bundle });
      this._assertTerm(current);

      if (!this._registry.live(next.worker)) { throw new Error('target worker disappeared'); }

      own.assignments.push(next);
      own.recoverable = own.recoverable.filter(token => token.unit !== unit);
      this._publishDirectory();
    } catch (error) {
      // A timed-out prepare may still finish. Keep the unit reserved; a prepared worker cannot tick.
      own.assignments = own.assignments.filter(token => token.unit !== unit);
      own.recoverable = [...own.recoverable.filter(token => token.unit !== unit), previous ?? next];

      if (same(this._directory?.authority, current)) { this._publishDirectory(); }

      throw error;
    }

    if (previous && !samePeer(previous.worker, next.worker) && this._workerAvailable(previous.worker)) {
      void this._registry.call(previous.worker, this.key, { op: 'release', authority: current, assignment: previous }).catch(() => {});
    }

    return next;
  }

  private _target(previous?: CapabilityAssignment): CapabilityProvider {
    const target = this._registry.providers(this.key).find(item => samePeer(item, this._registry.self));

    if (!target || target.capacity <= this._own!.assignments.filter(token => token.unit !== previous?.unit).length) { throw new Error('elected capability provider has no capacity'); }

    return target;
  }

  private async _prepare(token: CapabilityAssignment, raw: unknown): Promise<boolean> {
    if (!this._spec.worker || !same(token.coordinator, this._directory?.authority)) { throw new Error('worker implementation is unavailable'); }

    if (!samePeer(token.worker, token.coordinator)) { throw new Error('capability execution belongs to the elected provider'); }

    const preparing = this._preparing.get(token.unit);

    if (preparing) {
      if (!same(preparing.assignment, token)) { throw new Error('worker preparation is still pending'); }

      return await preparing.ready;
    }

    const bundle = this._bundle(raw);
    const previous = this._sessions.get(token.unit);

    if (previous && same(previous.assignment, token)) { return true; }

    if (previous && (previous.phase === 'active' || previous.pending > 0)) { throw new Error('old worker has not drained'); }

    if (this._sessions.size + this._preparing.size - Number(!!previous) >= (this.offer?.capacity ?? 0)) { throw new Error('worker capacity exceeded'); }

    let session: Session<C, P, S, R> | undefined;
    const context: CapabilityContext = {
      assignment: this._copy(token),
      isActive: () => session !== undefined && this._active(session),
      assertActive: () => { if (!session || !this._active(session)) { throw new Error('retired capability execution token'); } },
    };
    const initial = bundle.hasCheckpoint ? bundle.checkpoint : undefined;

    if (bundle.hasCheckpoint && !this._spec.accept.checkpoint(initial)) { throw new Error('incompatible checkpoint'); }

    const ready = Promise.resolve().then(async (): Promise<boolean> => {
      if (previous) { await this._dispose(previous); }

      const options = { context, checkpoint: bundle, accept: this._spec.accept, limits: { ...this._limits } };
      const worker = new LocalCapabilityExecution(this._spec.worker!(context, bundle.hasCheckpoint && this._spec.accept.checkpoint(initial) ? initial : undefined), options);

      if (this._stopped || !same(token.coordinator, this._directory?.authority)) {
        await worker.stop();
        throw new Error('capability authority changed during preparation');
      }

      session = { assignment: this._copy(token), context, worker, phase: 'prepared', tail: Promise.resolve(), pending: 0, lastPublish: -Infinity, lastTick: system.currentTick };
      this._sessions.set(token.unit, session);

      return true;
    });

    this._preparing.set(token.unit, { assignment: token, ready });

    try { return await ready; } finally { this._preparing.delete(token.unit); }
  }

  private async _command(message: Record<string, unknown>, sender: CapabilityPeer): Promise<unknown> {
    if (!assignment(message.assignment) || !isRecord(message.id) || !peer(message.id.client) || !positive(message.id.sequence)
      || !samePeer(message.id.client, sender) || !this._spec.accept.command(message.command)) { throw new Error('invalid capability command envelope'); }

    const session = this._sessions.get(message.assignment.unit);

    if (!session || !same(session.assignment, message.assignment) || !this._active(session)) { throw new Error('retired capability assignment'); }

    if (this._spec.authorize?.('request', message.assignment.unit, sender) === false) { throw new Error('capability operation denied'); }

    if (this._pending >= this._limits.maxPending) { throw new Error('capability request budget exceeded'); }

    const command = message.command;
    const id = { client: this._copy(message.id.client), sequence: message.id.sequence };

    this._pending++;
    session.pending++;
    const work = session.tail.then(async (): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> => {
      try { return { ok: true, value: await this._applyCommand(session, command, id) }; } catch (error) { return { ok: false, error }; }
    });

    session.tail = work.then(() => {});

    try {
      const result = await work;

      if (!result.ok) { throw result.error; }

      return result.value;
    } finally { this._pending--; session.pending--; }
  }

  private async _applyCommand(session: Session<C, P, S, R>, command: C, id: CapabilityCommandId): Promise<unknown> {
    session.context.assertActive();

    try {
      const result = await session.worker.command(command, id);

      session.context.assertActive();

      if (!this._spec.accept.result(result)) { throw new Error('invalid worker result'); }

      return this._copy(result);
    } catch (error) {
      if (!(error instanceof CapabilityCommandRejected)) { this._fault(session, error); }

      throw error;
    }
  }

  private _fitBundle(bundle: Bundle, envelope: (value: Bundle) => unknown = value => value): Bundle {
    // Sequence high-water marks survive eviction; an expired result must never authorize a replay.
    this._copy(envelope({ ...bundle, results: [] }));
    let low = 0;
    let high = bundle.results.length;

    while (low < high) {
      const middle = Math.floor((low + high) / 2);

      try { this._copy(envelope({ ...bundle, results: bundle.results.slice(middle) })); high = middle; } catch { low = middle + 1; }
    }

    return this._copy({ ...bundle, results: bundle.results.slice(low) });
  }

  private _bundle(value: unknown): Bundle {
    return checkpoint(value, { accept: this._spec.accept, limits: this._limits });
  }

  private _active(session: Session<C, P, S, R>): boolean {
    return !this._stopped && session.phase === 'active' && this._registry.live(this._registry.self)
      && same(this._directory?.assignments.find(token => token.unit === session.assignment.unit), session.assignment);
  }

  private _stateKey(token: CapabilityAssignment): string {
    return `${instanceKey(token.worker.incarnation)}${this.key}/unit/${encodeURIComponent(token.unit)}/${encodeURIComponent(JSON.stringify(token.coordinator))}/${token.generation}`;
  }

  private _workerAvailable(worker: CapabilityPeer): boolean {
    return this._registry.live(worker) && this._registry.providers(this.key).some(provider => samePeer(provider, worker) && provider.capacity > 0);
  }

  private _publishSession(session: Session<C, P, S, R>): void {
    const snapshot = session.worker.snapshot();

    if (!this._spec.accept.snapshot(snapshot)) { throw new Error('invalid worker snapshot'); }

    this._registry.node.state.set(this._registry.self.addon, this._stateKey(session.assignment), this._copy({ assignment: session.assignment, paused: session.phase !== 'active', snapshot }));
    session.lastPublish = system.currentTick;
  }

  private _publishDirectory(): void {
    if (!this._own) { return; }

    this._registry.node.state.set(this._registry.self.addon, this._registry.directoryKey(this.key, this._registry.self), this._copy(this._own));

    if (this._directory && same(this._directory.authority, this._own.authority)) {
      this._directory = this._copy(this._own);
      this._assignments.set(this._copy(this._own.assignments));
      this._recoverable.set(this._copy(this._own.recoverable));
      this._revision.set(value => value + 1);
    }
  }

  private _assertTerm(expected: CapabilityAuthority): void {
    if (this._stopped || !same(this._requireCoordinator(), expected)) { throw new Error('capability authority changed during operation'); }
  }

  private _fault(session: Session<C, P, S, R>, error: unknown): void {
    if (this._stopped || this._sessions.get(session.assignment.unit) !== session) { return; }

    session.phase = 'fault';
    this._failure.set(error instanceof Error ? error.message : String(error));

    try { this._publishSession(session); } catch {
      const key = this._stateKey(session.assignment);
      const previous = this._registry.node.state.get(this._registry.self.addon, key);

      if (isRecord(previous) && same(previous.assignment, session.assignment) && this._spec.accept.snapshot(previous.snapshot)) {
        this._registry.node.state.set(this._registry.self.addon, key, this._copy({ ...previous, paused: true }));
      }
    }
  }

  private async _dispose(session: Session<C, P, S, R>): Promise<void> {
    session.phase = 'frozen';
    this._sessions.delete(session.assignment.unit);
    this._registry.node.state.delete(this._registry.self.addon, this._stateKey(session.assignment));

    try { await session.worker.stop(); } catch (error) { this._failure.set(String(error)); }
  }

  private async _serial<T>(action: () => Promise<T>): Promise<T> {
    if (this._pending >= this._limits.maxPending) { throw new Error('capability request budget exceeded'); }

    this._pending++;
    const work = this._tail.then(async (): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
      try { return { ok: true, value: await action() }; } catch (error) { return { ok: false, error }; }
    });

    this._tail = work.then(() => {});

    try {
      const result = await work;

      if (!result.ok) { throw result.error; }

      return result.value;
    } finally { this._pending--; }
  }

  private _unitName(unit: string): void { if (!text(unit)) { throw new Error('invalid capability unit'); } }
  private _copy<T>(value: T): T { return copy(value, this._limits.maxPayloadBytes); }
}
