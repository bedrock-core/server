import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Capability, CapabilitySpec } from '../src/capabilities/types';
import { bindCapabilityWorker, defineCapabilityWorker } from '../src/capabilities/definition';

const engine = vi.hoisted(() => ({
  tick: 0, next: 0,
  jobs: new Map<number, { at: number; period: number; fn: () => void }>(),
  listeners: new Set<(event: { id: string; message: string }) => void>(),
  frames: [] as { id: string; message: string }[],
}));

vi.mock('@minecraft/server', () => {
  const schedule = (fn: () => void, delay = 1, period = 0): number => {
    const id = ++engine.next;

    engine.jobs.set(id, { at: engine.tick + Math.max(1, delay), period, fn });

    return id;
  };

  return { system: {
    get currentTick(): number { return engine.tick; },
    run: (fn: () => void): number => schedule(fn),
    runTimeout: (fn: () => void, ticks = 1): number => schedule(fn, ticks),
    runInterval: (fn: () => void, ticks = 1): number => schedule(fn, ticks, Math.max(1, ticks)),
    clearRun: (id: number): void => { engine.jobs.delete(id); },
    sendScriptEvent: (id: string, message: string): void => { engine.frames.push({ id, message }); },
    afterEvents: { scriptEventReceive: {
      subscribe: (fn: (event: { id: string; message: string }) => void): typeof fn => {
        engine.listeners.add(fn);

        return fn;
      },
      unsubscribe: (fn: (event: { id: string; message: string }) => void): void => { engine.listeners.delete(fn); },
    } },
  } };
});

const { SyncNode } = await import('../../sync/src/node');
const { AddonRegistry } = await import('../src/registries/addons');
const { CapabilityRegistry } = await import('../src/capabilities/registry');
const { isRecord } = await import('../src/guards');
const { copy } = await import('../src/capabilities/wire');

interface Counter { value: number; ticks: number }
type Spec = CapabilitySpec<number, Counter, Counter, number>;
type Worker = ReturnType<NonNullable<Spec['worker']>>;
type Handle = Capability<number, Counter, Counter, number>;
const peers: { node: InstanceType<typeof SyncNode>; addons: InstanceType<typeof AddonRegistry>; caps: InstanceType<typeof CapabilityRegistry> }[] = [];

function counter(options: Partial<Spec> = {}): Spec {
  const isCounter = (value: unknown): value is Counter => isRecord(value) && typeof value.value === 'number' && typeof value.ticks === 'number';

  return {
    id: 'test:counter', contract: 1, profile: 'counter-v1', implementation: '1.0.0', settleTicks: 2,
    accept: { command: (v): v is number => typeof v === 'number', checkpoint: isCounter, snapshot: isCounter, result: (v): v is number => typeof v === 'number' },
    worker: (_context, checkpoint): Worker => {
      const state = { ...(checkpoint ?? { value: 0, ticks: 0 }) };

      return {
        command: (amount): number => {
          state.value += amount;

          return state.value;
        },
        tick: (): void => { state.ticks++; },
        checkpoint: (): Counter => ({ ...state }), snapshot: (): Counter => ({ ...state }), stop: (): void => {},
      };
    },
    ...options,
  };
}

function addon(pack: string, spec = counter(), incarnation = `${pack}-${peers.length}`): { handle: Handle } & typeof peers[number] {
  const manifest = { format_version: 3, namespace: `test_${pack}`, header: { name: pack, version: '1.0.0' }, modules: [] };
  const node = new SyncNode({ id: `test_${pack}`, instanceId: incarnation, version: '1.0.0', meta: { manifest, runtimeVersion: '0.3.0' } });
  const addons = new AddonRegistry(node.discovery, manifest, incarnation);

  node.start();
  addons.start();
  const caps = new CapabilityRegistry(node, addons);
  const result = { node, addons, caps };

  peers.push(result);

  return { ...result, handle: caps.define(spec) };
}

async function advance(ticks = 1): Promise<void> {
  for (let n = 0; n < ticks; n++) {
    engine.tick++;

    for (const [id, job] of [...engine.jobs]) {
      if (!engine.jobs.has(id) || job.at > engine.tick) { continue; }

      if (job.period) { job.at += job.period; } else { engine.jobs.delete(id); }

      job.fn();
    }

    for (const event of engine.frames.splice(0)) { for (const listener of [...engine.listeners]) { listener(event); } }

    for (let i = 0; i < 20; i++) { await Promise.resolve(); }
  }
}

async function take<T>(promise: Promise<T>, ticks = 500): Promise<T> {
  let done = false;
  let value: T | undefined;
  let error: unknown;

  void promise.then((result) => { value = result; done = true; }, (reason) => { error = reason; done = true; });

  for (let i = 0; !done && i < ticks; i++) { await advance(); }

  if (!done) { throw new Error('test operation did not settle'); }

  if (error) { throw error; }

  return value!;
}

beforeEach(() => { engine.tick = 0; engine.next = 0; engine.jobs.clear(); engine.listeners.clear(); engine.frames = []; });
afterEach(() => {
  for (const entry of peers.splice(0)) { entry.caps.stop(); entry.addons.stop(); entry.node.stop(); }

  vi.restoreAllMocks();
});

describe('capabilities over the real sync stack', () => {
  it('rejects backend execution even when an untyped caller supplies it', () => {
    const spec = { ...counter(), backend: { prepare: (): Promise<object> => Promise.resolve({}) } };

    expect(() => addon('invalid_backend', spec)).toThrow('capabilities execute in game');
  });

  it('pauses a worker that tries to run an asynchronous tick', async () => {
    const base = counter();
    const a = addon('a', counter({ worker: (context, initial): Worker => ({ ...base.worker!(context, initial), tick: (): Promise<void> => Promise.resolve() }) }));

    await advance(15);
    await take(a.handle.create('async_tick'));
    await advance(3);
    expect(a.handle.failure.get()).toContain('capability tick must be synchronous');
    expect(a.handle.state('async_tick').get()?.paused).toBe(true);
  });

  it('binds a local worker to services owned by the elected addon', async () => {
    const base = counter();
    const portable = defineCapabilityWorker({ id: base.id, contract: base.contract, profile: base.profile, accept: base.accept,
      worker: base.worker!,
    });
    const local = bindCapabilityWorker(portable, undefined);
    const a = addon('a', { ...base, worker: local.worker });

    await advance(15);
    await take(a.handle.create('counter', { value: 5, ticks: 0 }));
    expect(await take(a.handle.request('counter', 3))).toBe(8);
    expect(a.handle.state('counter').get()?.paused).toBe(false);
  });

  it('routes every addon through one elected worker and preserves retry history on adoption', async () => {
    const base = counter();
    const local = vi.fn(base.worker);
    const a = addon('a', { ...base, worker: local });

    addon('b', counter({ implementation: '2.0.0' }));

    await advance(15);
    expect((await take(a.handle.create('backend'))).worker.addon).toBe('test_b');
    const id = a.handle.commandId();

    expect(await take(a.handle.request('backend', 7, { id }))).toBe(7);
    expect(local).not.toHaveBeenCalled();
    const c = addon('c', counter({ implementation: '3.0.0' }));

    await advance(20);
    await take(c.handle.recover('backend', 'adopt'));
    expect(await take(a.handle.request('backend', 7, { id }))).toBe(7);
    expect(await take(a.handle.request('backend', 1))).toBe(8);
  });

  it('elects compatible implementation versions with stable ties, independently of other contracts', async () => {
    const a = addon('a', counter({ implementation: '1.2.0' }));
    const b = addon('b', counter({ implementation: '1.10.0' }));
    const c = addon('c', counter({ implementation: '1.10.0' }));
    const other = addon('other', counter({ contract: 2, implementation: '99.0.0' }));

    await advance(15);
    expect(a.handle.coordinator.get()?.addon).toBe('test_b');
    expect(c.handle.coordinator.get()?.addon).toBe('test_b');
    expect(other.handle.coordinator.get()?.addon).toBe('test_other');
    expect(b.handle.providers.get()).toHaveLength(3);
    expect(a.node.discovery.getPeer('test_b')?.instanceId).toBe(b.node.bus.instanceId);
  });

  it('leaves consumers unavailable without a provider and separates engine profiles', async () => {
    const client = addon('client', counter({ implementation: undefined, worker: undefined }));

    addon('incompatible', counter({ profile: 'different-engine' }));
    await advance(15);
    expect(client.handle.status.get()).toBe('unavailable');
    await expect(client.handle.create('u')).rejects.toThrow('unavailable');
    addon('provider');
    await advance(15);
    expect(client.handle.status.get()).toBe('ready');
    expect(client.handle.coordinator.get()?.addon).toBe('test_provider');
  });

  it('creates once, runs ticks locally, routes commands and exposes read-only mirrored snapshots', async () => {
    const a = addon('a');
    const b = addon('b');

    await advance(15);
    const token = await take(b.handle.create('machine'));

    expect(token.worker.addon).toBe('test_a');
    expect(await take(b.handle.create('machine'))).toEqual(token);
    expect(await take(b.handle.request('machine', 7))).toBe(7);
    await advance(8);
    expect(b.handle.state('machine').get()?.snapshot.value).toBe(7);
    expect(b.handle.state('machine').get()?.snapshot.ticks).toBeGreaterThan(0);
    const view = b.handle.state('machine').get()!;

    view.snapshot.value = 900;
    expect(b.handle.state('machine').get()?.snapshot.value).toBe(7);
    expect(a.handle.assignments.get()).toHaveLength(1);
  });

  it('adopts a unit across elected owners with its checkpoint, retry history and fenced tokens', async () => {
    const a = addon('a');
    const b = addon('b');

    await advance(15);
    const original = await take(a.handle.create('u'));
    const id = b.handle.commandId();

    expect(await take(b.handle.request('u', 5, { id }))).toBe(5);
    const c = addon('c', counter({ implementation: '2.0.0' }));

    await advance(20);
    const second = await take(c.handle.recover('u', 'adopt'));

    expect(second!.worker.addon).toBe('test_c');
    expect(second!.coordinator.term).toBeGreaterThan(original.coordinator.term);
    expect(await take(b.handle.request('u', 5, { id }))).toBe(5);
    expect(await take(b.handle.request('u', 2))).toBe(7);
    const d = addon('d', counter({ implementation: '3.0.0' }));

    await advance(20);
    await take(d.handle.recover('u', 'adopt'));
    expect(await take(a.handle.request('u', 1))).toBe(8);
    await expect(take(a.caps.call(original.worker, `${encodeURIComponent('test:counter')}@1:counter-v1`, { op: 'command', assignment: original, command: 100, id: a.handle.commandId() }))).rejects.toThrow('retired');
  });

  it('rejects replay after result eviction, payload-changing retries and out-of-order sequences', async () => {
    const a = addon('a', counter({ limits: { historySize: 1 } }));

    await advance(10);
    await take(a.handle.create('u'));
    const first = a.handle.commandId();

    expect(await take(a.handle.request('u', 1, { id: first }))).toBe(1);
    await expect(take(a.handle.request('u', 9, { id: first }))).rejects.toThrow('different payload');
    const second = a.handle.commandId();
    const third = a.handle.commandId();

    expect(await take(a.handle.request('u', 3, { id: third }))).toBe(4);
    await expect(take(a.handle.request('u', 2, { id: second }))).rejects.toThrow('stale');
    await expect(take(a.handle.request('u', 1, { id: first }))).rejects.toThrow('expired');
  });

  it('pauses after elected owner loss and requires explicit rebuild or drop', async () => {
    const a = addon('a', counter({ implementation: '2.0.0' }));
    const b = addon('b');

    await advance(15);
    await take(b.handle.create('u'));
    await take(b.handle.request('u', 5));
    a.caps.stop(); a.addons.stop(); a.node.stop();
    await advance(360);
    expect(b.handle.assignments.get()).toHaveLength(0);
    expect(b.handle.recoverable.get()).toHaveLength(1);
    await expect(take(b.handle.create('u'))).rejects.toThrow('recovery');
    await expect(take(b.handle.recover('u', 'adopt'))).rejects.toThrow('unavailable');
    await take(b.handle.recover('u', 'rebuild', { value: 20, ticks: 0 }));
    expect(await take(b.handle.request('u', 1))).toBe(21);
  });

  it('retains inventory when the coordinator changes and adopts a frozen foreign worker', async () => {
    const a = addon('a', counter({ implementation: '1.0.0' }));

    addon('b', counter({ implementation: '1.0.0' }));

    await advance(15);
    await take(a.handle.create('u'));
    await take(a.handle.request('u', 12));
    const oldTerm = a.handle.coordinator.get()!;
    const c = addon('c', counter({ implementation: '2.0.0' }));

    await advance(20);
    expect(c.handle.isCoordinator).toBe(true);
    expect(c.handle.coordinator.get()!.term).toBeGreaterThan(oldTerm.term);
    expect(c.handle.recoverable.get().map(item => item.unit)).toEqual(['u']);
    await take(c.handle.recover('u', 'adopt'));
    expect(await take(c.handle.request('u', 1))).toBe(13);
  });

  it('does not pause active units when a lower-version provider arrives', async () => {
    const a = addon('a', counter({ implementation: '2.0.0' }));

    await advance(10);
    const before = await take(a.handle.create('u'));

    addon('b');
    await advance(15);
    expect(a.handle.assignments.get()).toEqual([before]);
    expect(a.handle.recoverable.get()).toEqual([]);
  });

  it('uses fresh incarnation keys after a namespace restarts, ignoring retained old offers', async () => {
    const a = addon('a', counter({ implementation: '1.0.0' }));
    const b = addon('b');

    await advance(15);

    for (let i = 0; i < 100; i++) { a.node.state.set('test_a', 'padding', i); }

    await advance(5);
    a.caps.stop(); a.addons.stop(); a.node.stop();
    const restarted = addon('a', counter({ implementation: '3.0.0' }), 'a-new-incarnation');

    await advance(20);
    expect(b.handle.coordinator.get()?.incarnation).toBe('a-new-incarnation');
    expect(restarted.handle.isCoordinator).toBe(true);
  });

  it('bounds elected provider capacity without spilling units into other addons', async () => {
    const a = addon('a', counter({ limits: { maxUnits: 1 } }));
    const local = vi.fn(counter().worker);
    const b = addon('b', counter({ worker: local }));

    await advance(15);
    expect((await take(b.handle.create('u'))).worker.addon).toBe('test_a');
    await expect(take(b.handle.create('v'))).rejects.toThrow('unit limit');
    expect(local).not.toHaveBeenCalled();
    await take(a.handle.close('u'));
    await advance(5);
    expect(b.handle.state('u').get()).toBeUndefined();
    expect((await take(b.handle.create('v'))).worker.addon).toBe('test_a');
  });

  it('fails closed on invalid result data and invalidates execution guards on stop', async () => {
    let active: (() => boolean) | undefined;
    const a = addon('a', counter({ worker: (context): Worker => {
      active = context.isActive;

      return { command: (): number => NaN, checkpoint: (): Counter => ({ value: 0, ticks: 0 }), snapshot: (): Counter => ({ value: 0, ticks: 0 }), stop: (): void => {} };
    } }));

    await advance(10);
    await take(a.handle.create('u'));
    expect(active!()).toBe(true);
    await expect(take(a.handle.request('u', 1))).rejects.toThrow('finite JSON');
    expect(active!()).toBe(false);
    expect(a.handle.failure.get()).toBeDefined();
    a.caps.stop();
    expect(a.handle.status.get()).toBe('stopped');
    expect(active!()).toBe(false);
  });

  it('bounds JSON by UTF-8 bytes and rejects silently lossy values', () => {
    expect(() => copy('😀', 5)).toThrow('byte budget');
    expect(copy('😀', 6)).toBe('😀');
    expect(() => copy({ omitted: undefined }, 100)).toThrow('finite JSON');
    expect(() => copy({ value: Infinity }, 100)).toThrow('finite JSON');
  });

  it('pauses a withdrawn elected capability while its addon remains present', async () => {
    const a = addon('a');
    const b = addon('b', counter({ implementation: '2.0.0' }));

    await advance(15);
    await take(a.handle.create('u'));
    b.handle.stop();
    await advance(15);
    expect(a.addons.has('test_b')).toBe(true);
    expect(a.handle.assignments.get()).toHaveLength(0);
    expect(a.handle.recoverable.get()).toHaveLength(1);
    await take(a.handle.recover('u', 'rebuild'));
    expect(await take(a.handle.request('u', 3))).toBe(3);
    expect(() => b.caps.define(counter())).toThrow('already declared');
  });

  it('recovers a faulted unit on its elected owner without changing addon placement', async () => {
    const base = counter();
    let reject = true;
    const a = addon('a', counter({ worker: (context, initial): Worker => {
      const worker = base.worker!(context, initial);

      return { ...worker, command: (amount, call): number | Promise<number> => {
        if (reject) { throw new Error('application failed'); }

        return worker.command(amount, call);
      } };
    } }));
    const b = addon('b');

    await advance(15);
    const original = await take(b.handle.create('u'));

    await expect(take(a.handle.recover('u', 'rebuild'))).rejects.toThrow('active');
    await expect(take(b.handle.request('u', 4))).rejects.toThrow('application failed');
    expect(b.handle.state('u').get()?.paused).toBe(true);
    await expect(take(b.handle.recover('u', 'rebuild'))).rejects.toThrow('coordinator');
    reject = false;
    const replacement = await take(a.handle.recover('u', 'rebuild', { value: 20, ticks: 0 }));

    expect(replacement!.worker).toEqual(original.worker);
    expect(replacement!.generation).toBeGreaterThan(original.generation);
    expect(await take(b.handle.request('u', 1))).toBe(21);
  });

  it('allows a timed-out command to finish and deduplicates its explicit retry', async () => {
    let release: (() => void) | undefined;
    let effects = 0;
    const a = addon('a', counter({ worker: (): Worker => ({
      command: async (_amount, context): Promise<number> => {
        await new Promise<void>((resolve) => { release = resolve; });
        context.assertActive();

        return ++effects;
      },
      checkpoint: (): Counter => ({ value: effects, ticks: 0 }), snapshot: (): Counter => ({ value: effects, ticks: 0 }), stop: (): void => {},
    }) }));

    await advance(10);
    await take(a.handle.create('u'));
    const id = a.handle.commandId();

    await expect(take(a.handle.request('u', 1, { id, timeoutTicks: 4 }))).rejects.toThrow('timed out');
    release!();
    await advance(5);
    expect(effects).toBe(1);
    expect(await take(a.handle.request('u', 1, { id }))).toBe(1);
    expect(effects).toBe(1);
  });

  it('drains an in-flight command before handover and invalidates its old effect guard', async () => {
    let release: (() => void) | undefined;
    let effects = 0;
    const a = addon('a', counter({ worker: (): Worker => ({
      command: async (_amount, context): Promise<number> => {
        await new Promise<void>((resolve) => { release = resolve; });
        context.assertActive();

        return ++effects;
      },
      checkpoint: (): Counter => ({ value: effects, ticks: 0 }), snapshot: (): Counter => ({ value: effects, ticks: 0 }), stop: (): void => {},
    }) }));

    await advance(15);
    await take(a.handle.create('u'));
    const pending = a.handle.request('u', 1).then(() => 'unexpected', error => String(error));

    await advance(3);
    const b = addon('b', counter({ implementation: '2.0.0' }));

    await advance(20);
    const adopting = b.handle.recover('u', 'adopt');

    await advance(4);
    release!();
    await take(adopting);
    expect(await pending).toContain('retired');
    expect(effects).toBe(0);
    expect(await take(a.handle.request('u', 5))).toBe(5);
  });

  it('enforces library admission policy before creating or executing a unit', async () => {
    const authorize: NonNullable<Spec['authorize']> = (_op, _unit, client) => client.addon === 'test_a';
    const a = addon('a', counter({ authorize }));
    const b = addon('b', counter({ authorize }));

    await advance(15);
    await expect(take(b.handle.create('u'))).rejects.toThrow('denied');
    await take(a.handle.create('u'));
    await expect(take(b.handle.request('u', 8))).rejects.toThrow('denied');
    expect(await take(a.handle.request('u', 1))).toBe(1);
  });

  it('fits checkpoint transfers by evicting cached results while preserving replay protection', async () => {
    const worker: NonNullable<Spec['worker']> = (_context, checkpoint): Worker => {
      let value = checkpoint?.value ?? 0;

      return {
        command: (amount): number => {
          value += amount;

          return value;
        },
        checkpoint: (): Counter => {
          const saved = { value, ticks: 0, padding: 'x'.repeat(1000) };

          return saved;
        },
        snapshot: (): Counter => ({ value, ticks: 0 }),
        stop: (): void => {},
      };
    };

    const options = { worker, limits: { maxPayloadBytes: 2048, historySize: 16 } };
    const a = addon('a', counter(options));

    await advance(15);
    await take(a.handle.create('u'));
    const ids = Array.from({ length: 12 }, () => a.handle.commandId());

    for (const id of ids) { await take(a.handle.request('u', 1, { id })); }

    const b = addon('b', counter({ ...options, implementation: '2.0.0' }));

    await advance(20);
    expect((await take(b.handle.recover('u', 'adopt')))!.worker.addon).toBe('test_b');
    expect(await take(a.handle.request('u', 1, { id: ids[11] }))).toBe(12);
    await expect(take(a.handle.request('u', 1, { id: ids[0] }))).rejects.toThrow('stale');
    expect(await take(a.handle.request('u', 1))).toBe(13);
  });

  it('closes without exporting an unusable checkpoint', async () => {
    const a = addon('a', counter({ worker: (): Worker => ({
      command: (): number => 0, checkpoint: (): Counter => { throw new Error('cannot serialize'); }, snapshot: (): Counter => ({ value: 0, ticks: 0 }), stop: (): void => {},
    }) }));

    await advance(10);
    await take(a.handle.create('u'));
    await take(a.handle.close('u'));
    expect(a.handle.assignments.get()).toEqual([]);
  });

  it('shares a round-robin soft budget across different capabilities in the same runtime', async () => {
    let time = 0;
    const seen = [0, 0];
    const spec = (index: number): Spec => counter({ id: `test:counter${index}`, worker: (): Worker => ({
      command: (): number => 0, checkpoint: (): Counter => ({ value: 0, ticks: 0 }), snapshot: (): Counter => ({ value: 0, ticks: 0 }), stop: (): void => {},
      tick: (): void => { time += 5; seen[index]++; },
    }) });
    const a = addon('a', spec(0));
    const second = a.caps.define(spec(1));

    vi.spyOn(Date, 'now').mockImplementation(() => time);
    a.caps.configure({ tickBudgetMs: 4 });
    await advance(10);
    await take(a.handle.create('one'));
    await take(second.create('two'));
    seen.fill(0);
    await advance(6);
    expect(seen).toEqual([3, 3]);
    expect(a.caps.metrics.get()).toMatchObject({ executed: 1, deferred: 1 });
  });

  it('bounds pending requests and distinct command clients', async () => {
    let release: (() => void) | undefined;
    const a = addon('a', counter({ limits: { maxPending: 1, maxClients: 1 }, worker: (): Worker => ({
      command: async (): Promise<number> => {
        await new Promise<void>((resolve) => { release = resolve; });

        return 1;
      },
      checkpoint: (): Counter => ({ value: 1, ticks: 0 }), snapshot: (): Counter => ({ value: 1, ticks: 0 }), stop: (): void => {},
    }) }));
    const b = addon('b');

    await advance(15);
    await take(a.handle.create('u'));
    const pending = a.handle.request('u', 1);

    await advance(3);
    await expect(take(a.handle.request('u', 2))).rejects.toThrow('request budget');
    release!();
    expect(await take(pending)).toBe(1);
    await expect(take(b.handle.request('u', 1))).rejects.toThrow('client budget');
  });

  it('reserves state after failed elected-owner preparation and permits explicit recovery', async () => {
    const a = addon('a');

    await advance(15);
    await take(a.handle.create('u'));
    await take(a.handle.request('u', 3));
    let unavailable = true;
    const base = counter();
    const b = addon('b', counter({ implementation: '2.0.0', worker: (context, initial): Worker => {
      if (unavailable) { throw new Error('worker unavailable'); }

      return base.worker!(context, initial);
    } }));

    await advance(20);
    await expect(take(b.handle.recover('u', 'adopt'))).rejects.toThrow('worker unavailable');
    expect(b.handle.assignments.get()).toHaveLength(0);
    expect(b.handle.recoverable.get()).toHaveLength(1);
    unavailable = false;
    await take(b.handle.recover('u', 'adopt'));
    expect(await take(a.handle.request('u', 1))).toBe(4);
  });

  it('keeps public assignment snapshots separate from execution authority', async () => {
    const a = addon('a');

    await advance(10);
    const returned = await take(a.handle.create('u'));

    returned.generation = 999;
    a.handle.assignments.get()[0].generation = 999;
    a.handle.coordinator.get()!.term = 999;
    expect(await take(a.handle.request('u', 2))).toBe(2);
  });

  it('rejects an oversized directory before allocating or retiring workers', async () => {
    const a = addon('a', counter({ limits: { maxPayloadBytes: 1200 } }));

    await advance(10);
    await take(a.handle.create('🌎'.repeat(100)));
    await expect(take(a.handle.create('☀'.repeat(200)))).rejects.toThrow('byte budget');
    expect(a.handle.assignments.get()).toHaveLength(1);
    expect(a.handle.recoverable.get()).toHaveLength(0);
    await take(a.handle.close('🌎'.repeat(100)));
  });

  it('recovers retained inventory from a consumer after all earlier providers disappear', async () => {
    const a = addon('a');

    const client = addon('client', counter({ implementation: undefined, worker: undefined }));

    await advance(15);
    await take(a.handle.create('retained'));
    await advance(5);
    expect(client.handle.assignments.get()).toHaveLength(1);
    a.caps.stop(); a.addons.stop(); a.node.stop();
    await advance(360);
    const b = addon('b');

    await advance(20);
    expect(b.handle.recoverable.get().map(token => token.unit)).toEqual(['retained']);
    await expect(take(b.handle.create('retained'))).rejects.toThrow('recovery');
    await take(b.handle.recover('retained', 'drop'));
  });
});
