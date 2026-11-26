import { observable, type ReadonlyObservable } from '@bedrock-core/observable';
import type { SyncNode, Unsubscribe } from '@bedrock-core/sync';
import { system } from '@minecraft/server';
import { isRecord } from '../guards';
import type { AddonRegistry } from '../registries/addons';
import { compareVersions } from '../version';
import { CapabilityHandle } from './service';
import { CapabilityTaskQueue, type CapabilityTask } from './scheduler';
import type { Capability, CapabilityMetrics, CapabilityPeer, CapabilityProvider, CapabilitySchedulerOptions, CapabilitySpec } from './types';
import { copy, directory, instanceKey, METHOD, offer, peer, ROOT, samePeer, type Directory, type Offer } from './wire';

interface Endpoint {
  key: string;
  offer: Offer | undefined;
  refresh(): void;
  receive(message: Record<string, unknown>, sender: CapabilityPeer): Promise<unknown>;
  tasks(): CapabilityTask[];
  stop(): void;
}

/** Discovery, RPC and a soft tick budget shared by every capability in one runtime. */
export class CapabilityRegistry {
  readonly self: CapabilityPeer;
  readonly metrics: ReadonlyObservable<CapabilityMetrics>;
  private readonly _metrics = observable<CapabilityMetrics>({ tick: 0, elapsedMs: 0, executed: 0, deferred: 0 });
  private readonly _endpoints = new Map<string, Endpoint>();
  private readonly _retained = new Map<string, Directory>();
  private readonly _declared = new Set<string>();
  private readonly _disposers: Unsubscribe[] = [];
  private _budgetMs = 4;
  private readonly _tasks = new CapabilityTaskQueue();
  private _refreshing = false;
  private _stopped = false;
  private _collided = false;

  constructor(readonly node: SyncNode, private readonly _addons: AddonRegistry) {
    this.self = { addon: node.id, incarnation: node.bus.instanceId };
    this.metrics = this._metrics;
    this._disposers.push(
      node.state.subscribe((change) => {
        if (!change.key.startsWith(ROOT)) { return; }

        for (const key of this._declared) { this._remember(key, change.ns, change.key, change.value); }

        this._refresh();
      }),
      _addons.addons.subscribe(() => this._refresh()),
      _addons.onNamespaceCollision(() => { this._collided = true; this._refresh(); }),
      node.rpc.onRequest(METHOD, (message, from) => {
        if (!isRecord(message) || !peer(message.sender) || message.sender.addon !== from || !this.live(message.sender)) {
          throw new Error('capability sender is not a live incarnation');
        }

        return this._receive(message, message.sender);
      }),
    );
    const run = system.runInterval(() => this._tick(), 1);

    this._disposers.push(() => system.clearRun(run));
    this._publish();
  }

  /** A cooperative scheduling budget, not a watchdog override or a callback time limit. */
  configure(options: CapabilitySchedulerOptions): void {
    if (!Number.isFinite(options.tickBudgetMs) || options.tickBudgetMs <= 0 || options.tickBudgetMs > 50) { throw new Error('tickBudgetMs must be in (0, 50]'); }

    this._budgetMs = options.tickBudgetMs;
  }

  /** Install a service declaration once per contract/profile in this runtime. */
  define<C, P, S, R>(spec: CapabilitySpec<C, P, S, R>): Capability<C, P, S, R> {
    if (this._stopped) { throw new Error('capability registry is stopped'); }

    const handle = new CapabilityHandle(this, spec);

    if (this._declared.has(handle.key)) { throw new Error(`capability '${spec.id}' is already declared in this runtime`); }

    if (this._declared.size >= 64) { throw new Error('capability declaration limit exceeded'); }

    this._endpoints.set(handle.key, handle);
    this._declared.add(handle.key);
    this._publish();
    this._refresh();

    return handle;
  }

  /** Current incarnations only. Namespace collisions disable capability authority. */
  live(candidate: CapabilityPeer): boolean {
    if (this._stopped || this._collided) { return false; }

    if (candidate.addon === this.self.addon) { return samePeer(candidate, this.self); }

    return this._addons.has(candidate.addon) && this.node.discovery.getPeer(candidate.addon)?.instanceId === candidate.incarnation;
  }

  providers(key: string): CapabilityProvider[] {
    return this._advertisements(key).filter(value => value.provider).map(({ provider: _provider, ...value }) => value);
  }

  /** Consumers retain recovery inventory without participating in provider election. */
  participants(key: string): CapabilityPeer[] {
    return this._advertisements(key).map(value => ({ addon: value.addon, incarnation: value.incarnation }));
  }

  /** Include discovered addons whose declaration snapshot has not arrived yet. */
  surveyTargets(key: string): CapabilityPeer[] {
    return this._addons.all().flatMap((addon) => {
      const incarnation = addon.self ? this.self.incarnation : this.node.discovery.getPeer(addon.id)?.instanceId;

      if (!incarnation) { return []; }

      const offers = this.node.state.get(addon.id, `${instanceKey(incarnation)}offers`);

      return !Array.isArray(offers) || offers.some(value => offer(value) && value.key === key) ? [{ addon: addon.id, incarnation }] : [];
    });
  }

  private _advertisements(key: string): (CapabilityProvider & { provider: boolean })[] {
    if (this._stopped || this._collided) { return []; }

    return this._addons.all().flatMap((addon) => {
      const incarnation = addon.self ? this.self.incarnation : this.node.discovery.getPeer(addon.id)?.instanceId;

      if (!incarnation) { return []; }

      const values = this.node.state.get(addon.id, `${instanceKey(incarnation)}offers`);

      if (!Array.isArray(values) || values.length > 64) { return []; }

      return values.filter(offer).filter(value => value.key === key).map(value => ({
        addon: addon.id, incarnation, implementation: value.implementation, capacity: value.capacity, provider: value.provider,
      }));
    }).sort((a, b) => compareVersions(b.implementation, a.implementation) || (a.addon < b.addon ? -1 : a.addon > b.addon ? 1 : 0));
  }

  directoryKey(key: string, owner: CapabilityPeer): string { return `${instanceKey(owner.incarnation)}${key}/directory`; }

  /** Retained directories are recovery inventory, never evidence that an old owner is active. */
  history(key: string): Directory[] {
    for (const namespace of this.node.state.namespaces()) {
      for (const [name, value] of Object.entries(this.node.state.getNamespace(namespace))) {
        this._remember(key, namespace, name, value);
      }
    }

    const retained = this._retained.get(key);

    return retained ? [retained] : [];
  }

  private _remember(key: string, namespace: string, name: string, value: unknown): void {
    if (!directory(value) || value.authority.addon !== namespace || name !== this.directoryKey(key, value.authority)) { return; }

    const previous = this._retained.get(key);

    if (previous && (previous.authority.term > value.authority.term
      || (previous.authority.term === value.authority.term && previous.authority.addon < value.authority.addon))) { return; }

    try { this._retained.set(key, copy(value, 262144)); } catch { /* Oversized inventory cannot be retained. */ }
  }

  async call(target: CapabilityPeer, key: string, message: Record<string, unknown>, timeoutTicks = 80): Promise<unknown> {
    if (!this.live(target)) { throw new Error('capability target incarnation is unavailable'); }

    if (!Number.isSafeInteger(timeoutTicks) || timeoutTicks < 1) { throw new Error('invalid capability timeout'); }

    const wire = { ...message, capability: key, sender: this.self };

    return await this.node.rpc.request(target.addon, METHOD, wire, { timeoutTicks });
  }

  remove(key: string): void {
    this._endpoints.delete(key);

    if (!this._stopped) { this._publish(); }
  }

  stop(): void {
    if (this._stopped) { return; }

    this._stopped = true;

    for (const handle of [...this._endpoints.values()]) { handle.stop(); }

    this.node.state.delete(this.self.addon, `${instanceKey(this.self.incarnation)}offers`);

    for (const dispose of this._disposers.splice(0)) { dispose(); }

    this._retained.clear();
  }

  private async _receive(message: Record<string, unknown>, sender: CapabilityPeer): Promise<unknown> {
    const handle = typeof message.capability === 'string' ? this._endpoints.get(message.capability) : undefined;

    if (this._stopped || this._collided) { throw new Error('capability is unavailable'); }

    if (message.op === 'inventory' && typeof message.capability === 'string') { return this.history(message.capability)[0] ?? null; }

    if (!handle) { throw new Error('capability is not declared'); }

    return await handle.receive(message, sender);
  }

  private _publish(): void {
    const offers = [...this._endpoints.values()].flatMap(handle => handle.offer ? [handle.offer] : []);

    this.node.state.set(this.self.addon, `${instanceKey(this.self.incarnation)}offers`, copy(offers, 32768));
  }

  private _refresh(): void {
    if (this._stopped || this._refreshing) { return; }

    this._refreshing = true;

    try { for (const endpoint of this._endpoints.values()) { endpoint.refresh(); } } finally { this._refreshing = false; }
  }

  private _tick(): void {
    this._refresh();
    const tasks = [...this._endpoints.values()].flatMap(handle => handle.tasks());

    this._metrics.set({ tick: system.currentTick, ...this._tasks.run(tasks, this._budgetMs) });
  }
}
