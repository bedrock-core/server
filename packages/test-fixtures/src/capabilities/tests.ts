import { system } from '@minecraft/server';
import { register } from '@minecraft/server-gametest';
import { Runtime } from '@bedrock-core/server-runtime';
import type { SnapshotEntry } from '@bedrock-core/sync';
import {
  CONTROLLER, METHOD, OFFERS_KEY, WORKERS, checksum, compute, elect, sameAssignment, fixtureValue,
  type Assignment, type Checkpoint, type Command, type Offer, type WorkInterval,
} from './protocol';

const runtime = new Runtime();

runtime.register({ manifest: { format_version: 3, namespace: 'cap_' + ('probe_controller'), header: { name: 'Capability probes', version: '1.0.0' }, modules: [] } });
(globalThis as typeof globalThis & { capabilityProbeRealm?: string }).capabilityProbeRealm = CONTROLLER;

const node = runtime.capabilities.node;
let queue = Promise.resolve();
let serial = 0;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) { throw new Error(message); }
}

function equal(actual: unknown, expected: unknown, message: string): void {
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${message}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
}

function wait(ticks: number): Promise<void> {
  return new Promise(resolve => system.runTimeout(resolve, ticks));
}

async function until(check: () => boolean, ticks = 100): Promise<void> {
  const deadline = system.currentTick + ticks;

  while (!check()) {
    assert(system.currentTick < deadline, `condition did not settle within ${ticks} ticks`);
    await wait(1);
  }
}

function call<T = Record<string, unknown>>(worker: string, op: string, args: Record<string, unknown> = {}, timeoutTicks = 200): Promise<T> {
  return node.rpc.request(worker, METHOD, { op, ...args }, { timeoutTicks }).then(value => fixtureValue<T>(value));
}

function report(name: string, values: Record<string, unknown>): void {
  console.warn(`CAPABILITY_SPIKE ${JSON.stringify({ kind: 'measurement', name, ...values })}`);
}

function probe(name: string, run: (session: string) => Promise<void>): void {
  register('capabilities', name, (test) => {
    queue = queue.then(async () => {
      const session = `${name}:${++serial}`;

      try {
        await until(() => WORKERS.every(worker => runtime.registry.has(worker)), 120);
        await run(session);
        console.warn(`CAPABILITY_SPIKE ${JSON.stringify({ kind: 'test', name, outcome: 'pass' })}`);
        test.succeed();
      } catch (error) {
        console.warn(`CAPABILITY_SPIKE ${JSON.stringify({ kind: 'test', name, outcome: 'fail', error: String(error) })}`);
        test.fail(String(error));
      }
    }).catch(() => { /* GameTest owns the recorded failure; subsequent probes still run. */ });
  }).structureName('core:empty').tag('capabilities').batch('capabilities').maxTicks(6000);
}

function assignment(worker: string, generation = 1, term = 'term-1'): Assignment {
  return { coordinator: CONTROLLER, term, generation, worker };
}

function command(sequence: number, amount = 1, step = 1, sender = CONTROLLER): Command {
  return { sender, sequence, step, amount };
}

async function setOffers(rows: Offer[][]): Promise<void> {
  await Promise.all(WORKERS.map((worker, index) => call(worker, 'offers', { offers: rows[index] })));
  await until(() => WORKERS.every((worker, index) => JSON.stringify(node.state.get(worker, OFFERS_KEY)) === JSON.stringify(rows[index])));
  await wait(5);
}

probe('declaration_lifecycle', async () => {
  const results = await Promise.all(WORKERS.map(worker => call(worker, 'lifecycle')));

  for (const result of results) { equal(result, { installs: 1, stops: 1, value: 42 }, 'declaration lifecycle'); }
});

probe('physical_pack_isolation', async () => {
  const identities = await Promise.all(WORKERS.map(worker => call(worker, 'identity')));

  equal(identities.map(row => row.heap), [...WORKERS], 'pack globals must be isolated from controller and each other');
  assert(new Set([node.bus.instanceId, ...identities.map(row => row.instance)]).size === 4, 'four distinct transport instances required');
  assert(identities.every((row, i) => row.id === WORKERS[i] && row.installed === 1), 'every physical worker must register its declaration');
  report('physical_packs', { controller: CONTROLLER, workers: identities });
});

probe('contract_and_worker_compatibility', async () => {
  await setOffers([
    [{ id: 'probe:grid', contract: 1, implementation: '1.9.0', engine: 'probe-v1' }, { id: 'probe:heat', contract: 1, implementation: '3.0.0', engine: 'probe-v1' }],
    [{ id: 'probe:grid', contract: 1, implementation: '1.10.0', engine: 'probe-v1' }, { id: 'probe:heat', contract: 1, implementation: '1.0.0', engine: 'probe-v1' }],
    [{ id: 'probe:grid', contract: 2, implementation: '99.0.0', engine: 'probe-v2' }],
  ]);

  for (const worker of WORKERS) {
    equal(await call(worker, 'elect', { id: 'probe:grid', contract: 1 }), WORKERS[1], 'compatible grid owner');
    equal(await call(worker, 'elect', { id: 'probe:heat', contract: 1 }), WORKERS[0], 'independent heat owner');
    equal(await call(worker, 'elect', { id: 'probe:grid', contract: 2, engine: 'probe-v2' }), WORKERS[2], 'separate contract major');
    equal(await call(worker, 'elect', { id: 'probe:grid', contract: 2 }), null, 'incompatible worker engine excluded');
  }
});

probe('stable_tie_and_missing_provider', async () => {
  const offer = { id: 'probe:tie', contract: 1, implementation: '4.0.0', engine: 'probe-v1' };

  await setOffers([[offer], [offer], [offer]]);

  for (const worker of WORKERS) {
    equal(await call(worker, 'elect', { id: offer.id, contract: 1 }), WORKERS[0], 'namespace tie-break');
    equal(await call(worker, 'elect', { id: 'probe:missing', contract: 1 }), null, 'missing provider is an empty result');
  }
});

probe('startup_election_churn', async () => {
  await setOffers([[], [], []]);
  const transitions: { owner: string | null; tick: number }[] = [];

  const sample = (): void => {
    const rows = WORKERS.map(worker => ({ worker, offers: node.state.get<Offer[]>(worker, OFFERS_KEY) ?? [] }));
    const owner = elect(rows, 'probe:churn', 1) ?? null;

    if (transitions.at(-1)?.owner !== owner) { transitions.push({ owner, tick: system.currentTick }); }
  };

  const unsubscribe = node.state.subscribe((change) => { if (change.key === OFFERS_KEY) { sample(); } });

  try {
    sample();

    for (let i = 0; i < WORKERS.length; i++) {
      await call(WORKERS[i], 'offers', { offers: [{ id: 'probe:churn', contract: 1, implementation: `${i + 1}.0.0`, engine: 'probe-v1' }] });
      await until(() => transitions.at(-1)?.owner === WORKERS[i]);
      await wait(4);
    }

    const settled = system.currentTick;

    await wait(110);
    equal(transitions.map(row => row.owner), [null, ...WORKERS], 'staggered offers must converge and heartbeats must not churn ownership');
    report('election_churn', { transitions, observedQuietTicks: system.currentTick - settled, scope: 'three staggered offers, not an automatic production settle window' });
  } finally { unsubscribe(); }
});

probe('peer_timeout_detection', async (session) => {
  const peerId = `cap_ephemeral_${serial}`;

  await call(WORKERS[1], 'ephemeral', { id: peerId });
  await until(() => runtime.registry.has(peerId));
  await call(WORKERS[1], 'stopEphemeral', { id: peerId });
  const start = system.currentTick;

  await until(() => !runtime.registry.has(peerId), 380);
  report('peer_expiry', { session, ticksAfterStopReply: system.currentTick - start, scope: 'controlled SyncNode.stop in a foreign pack; no physical pack unload' });
});

probe('owner_namespace_enforcement', async (session) => {
  await call(WORKERS[1], 'write', { key: session, value: 11 });
  await until(() => node.state.get(WORKERS[1], session) === 11);
  const before = node.state.droppedForeign;

  await call(WORKERS[0], 'write', { ns: WORKERS[1], key: session, value: 999 });
  await wait(8);
  equal(node.state.get(WORKERS[1], session), 11, 'foreign namespace write must not replace owner state');
  assert(node.state.droppedForeign > before, 'foreign delta must be observed and rejected');
});

probe('cross_pack_late_snapshot', async (session) => {
  const value = { revision: 7, rows: Array.from({ length: 100 }, (_, i) => ({ i, text: 'snapshot'.repeat(8) })) };

  await call(WORKERS[0], 'write', { key: session, value });
  await wait(12);
  const snapshot = await call<SnapshotEntry[]>(WORKERS[2], 'lateMirror', { id: `cap_late_${serial}`, ns: WORKERS[0] });

  equal(snapshot.find(entry => entry.k === session)?.v, value, 'fresh foreign-pack node must reconstruct prior state');
});

probe('adoption_tombstones_and_retired_namespace', async (session) => {
  const removed = `${session}:removed`;

  await call(WORKERS[0], 'write', { key: session, value: { counter: 42 } });
  await call(WORKERS[0], 'write', { key: removed, value: 'obsolete' });
  await call(WORKERS[0], 'delete', { key: removed });
  await call(WORKERS[1], 'write', { key: removed, value: 'stale destination' });
  await wait(12);
  await call(WORKERS[1], 'adopt', { ns: WORKERS[0] });
  await call(WORKERS[1], 'adopt', { ns: WORKERS[0] });
  await until(() => checksum(node.state.get(WORKERS[1], session)) === checksum({ counter: 42 }));
  equal(node.state.get(WORKERS[1], removed), undefined, 'adoption must preserve tombstones');
  await call(WORKERS[0], 'write', { key: session, value: { counter: -1 } });
  await wait(8);
  equal(node.state.get(WORKERS[1], session), { counter: 42 }, 'retired namespace cannot alter selected owner namespace');
});

probe('assignment_generation_and_coordinator_term', async (session) => {
  const old = assignment(WORKERS[0]);
  const pending = call<{ assignment: Assignment }>(WORKERS[0], 'delay', { assignment: old, ticks: 15 });
  const current = assignment(WORKERS[0], 3, 'term-2');

  await call(WORKERS[0], 'open', { session, assignment: current });
  const stale = await call(WORKERS[0], 'command', { session, assignment: old, command: command(1) });

  assert(!stale.accepted, 'A-to-B-to-A and coordinator replacement must reject the original assignment');

  for (const invalid of [{ ...current, generation: 1 }, { ...current, term: 'term-1' }]) {
    const response = await call(WORKERS[0], 'command', { session, assignment: invalid, command: command(99) });

    assert(!response.accepted, 'generation and coordinator term must each be checked independently');
  }

  const reply = await pending;

  assert(!sameAssignment(reply.assignment, current), 'late old-owner reply must be distinguishable from the current owner');
  const accepted = await call(WORKERS[0], 'command', { session, assignment: current, command: command(1) });

  assert(accepted.accepted, 'current assignment must accept the command');
});

probe('checkpoint_handover_pending_commands', async (session) => {
  const old = assignment(WORKERS[0]);
  const next = assignment(WORKERS[1], 2);

  await call(WORKERS[0], 'open', { session, assignment: old });
  await call(WORKERS[0], 'commands', { session, assignment: old, commands: [command(1, 10), command(2, 7, 2)] });
  await call(WORKERS[0], 'commit', { session, assignment: old, step: 1 });
  const checkpoint = await call<Checkpoint>(WORKERS[0], 'freeze', { session });

  equal(checkpoint.value, 10, 'checkpoint includes completed work');
  equal(checkpoint.pending.length, 1, 'checkpoint includes queued future work');
  await call(WORKERS[1], 'open', { session, assignment: next, checkpoint });
  const rejected = await call(WORKERS[0], 'command', { session, assignment: old, command: command(3) });

  assert(!rejected.accepted, 'frozen old worker must refuse more work');
  const duplicate = await call(WORKERS[1], 'command', { session, assignment: next, command: command(1, 10, 2) });

  assert(!duplicate.accepted && duplicate.reason === 'duplicate', 'deduplication state must survive migration');
  const final = await call<Checkpoint>(WORKERS[1], 'commit', { session, assignment: next, step: 2 });

  equal(final.value, 17, 'new worker continues without loss or duplicate application');
  equal(final.applied, [`${CONTROLLER}:1`, `${CONTROLLER}:2`], 'commands apply once across handover');
});

probe('namespace_is_not_a_global_lock', async (session) => {
  const a = assignment(WORKERS[0]);
  const b = assignment(WORKERS[1]);

  await Promise.all([call(WORKERS[0], 'open', { session, assignment: a }), call(WORKERS[1], 'open', { session, assignment: b })]);
  const results = await Promise.all([
    call(WORKERS[0], 'command', { session, assignment: a, command: command(1) }),
    call(WORKERS[1], 'command', { session, assignment: b, command: command(1) }),
  ]);

  assert(results.every(result => result.accepted), 'negative control must actually demonstrate two locally valid owners');
  report('split_authority_negative_control', { acceptedWorkers: 2, finding: 'namespace ownership alone does not fence execution or Minecraft world effects' });
});

probe('command_order_duplicate_and_late', async (session) => {
  const current = assignment(WORKERS[2]);

  await call(WORKERS[2], 'open', { session, assignment: current });
  await call(WORKERS[2], 'commands', { session, assignment: current, commands: [command(3, 3, 2, 'b'), command(2, 2, 1, 'a'), command(1, 1, 1, 'a')] });
  const duplicate = await call(WORKERS[2], 'command', { session, assignment: current, command: command(1, 99, 1, 'a') });

  assert(duplicate.reason === 'duplicate', 'duplicate must not enter the queue');
  const result = await call<Checkpoint>(WORKERS[2], 'commit', { session, assignment: current, step: 2 });

  equal(result.applied, ['a:1', 'a:2', 'b:3'], 'explicit simulation barrier orders by step, sender and sequence');
  equal(result.value, 6, 'duplicate has no side effect');
  const late = await call(WORKERS[2], 'command', { session, assignment: current, command: command(4, 1, 1) });

  assert(late.reason === 'late', 'past-step command needs an explicit rejection policy');
});

probe('rpc_timeout_does_not_cancel_execution', async () => {
  const before = await call<number>(WORKERS[0], 'effects');
  let timedOut = false;

  try { await call(WORKERS[0], 'delayedEffect', { ticks: 18 }, 5); } catch (error) { timedOut = String(error).includes('timed out'); }

  assert(timedOut, 'caller must observe its configured RPC timeout');
  await wait(24);
  equal(await call(WORKERS[0], 'effects'), before + 1, 'remote handler continues after the caller times out');
  report('timeout_semantics', { remoteEffectAfterTimeout: true, finding: 'retries need idempotency; timeout is not cancellation' });
});

probe('chunked_checkpoint_roundtrip', async () => {
  for (const chars of [8_000, 64_000]) {
    const value = { schema: 1, pending: Array.from({ length: Math.ceil(chars / 100) }, (_, i) => ({ sequence: i, padding: '漢'.repeat(30) })) };
    const start = system.currentTick;
    const reply = await call(WORKERS[1], 'echo', { value }, 300);

    equal(reply.checksum, checksum(value), 'chunked checkpoint must arrive intact');
    report('checkpoint_roundtrip', { chars: reply.chars, ticks: system.currentTick - start });
  }
});

probe('rpc_latency_and_command_batching', async (session) => {
  const samples: { ticks: number; ms: number }[] = [];

  for (let i = 0; i < 20; i++) {
    const tick = system.currentTick;
    const ms = Date.now();

    await call(WORKERS[0], 'echo', { value: i });
    samples.push({ ticks: system.currentTick - tick, ms: Date.now() - ms });
  }

  report('rpc_latency', { samples });
  const amount = 48;
  const modes: Record<string, unknown>[] = [];

  for (const batched of [false, true]) {
    const current = assignment(WORKERS[1]);
    const key = `${session}:${batched}`;

    await call(WORKERS[1], 'open', { session: key, assignment: current });
    let messages = 0;
    const listener = system.afterEvents.scriptEventReceive.subscribe((event) => {
      if (event.message.includes(node.bus.instanceId)) { messages++; }
    }, { namespaces: ['bedrock-core'] });
    const start = system.currentTick;
    const startMs = Date.now();
    const commands = Array.from({ length: amount }, (_, i) => command(i));

    try {
      if (batched) {
        await call(WORKERS[1], 'commands', { session: key, assignment: current, commands });
      } else {
        await Promise.all(commands.map(cmd => call(WORKERS[1], 'command', { session: key, assignment: current, command: cmd })));
      }
    } finally { system.afterEvents.scriptEventReceive.unsubscribe(listener); }

    const ticks = system.currentTick - start;
    const ms = Date.now() - startMs;
    const result = await call<Checkpoint>(WORKERS[1], 'commit', { session: key, assignment: current, step: 1 });

    equal(result.value, amount, 'batching must preserve every command');
    modes.push({ batched, commands: amount, ticks, ms, controllerWireMessages: messages });
  }

  report('command_batching', { modes });
});

async function publication(session: string, chars: number): Promise<void> {
  const count = 40;
  const observed = new Map<string, { sequences: Set<number>; lag: number[]; last: number }>();

  for (const worker of WORKERS) { observed.set(worker, { sequences: new Set(), lag: [], last: 0 }); }

  const unsubscribe = node.state.subscribe((change) => {
    if (change.key !== session || !observed.has(change.ns)) { return; }

    const value = fixtureValue<{ sequence: number; tick: number; padding: string }>(change.value);
    const row = observed.get(change.ns)!;

    assert(value.padding.length === chars, 'replicated payload length');
    row.sequences.add(value.sequence);
    row.lag.push(system.currentTick - value.tick);
    row.last = value.sequence;
  });

  try {
    const startMs = Date.now();
    const writes = await Promise.all(WORKERS.map(worker => call(worker, 'publish', { key: session, chars, count }, 400)));

    await until(() => [...observed.values()].every(row => row.last === count), 200);
    const durationMs = Date.now() - startMs;
    const receivers = [...observed].map(([worker, row]) => ({ worker, received: row.sequences.size, maxLagTicks: Math.max(...row.lag), meanLagTicks: row.lag.reduce((a, b) => a + b, 0) / row.lag.length }));

    assert(receivers.every(row => row.received === count), 'every published sequence must arrive at the controller');
    report(`state_20hz_${chars}`, { workers: 3, chars, ticksPerUpdate: 1, countPerWorker: count, durationMs, writes, receivers });
  } finally { unsubscribe(); }
}

probe('state_stream_1kb_20hz', session => publication(session, 1_000));
probe('state_stream_10kb_20hz', session => publication(session, 10_000));

probe('owner_restart_incarnation', async (session) => {
  const id = `cap_restart_${serial}`;
  const nextId = `${id}_epoch2`;

  try {
    await call(WORKERS[2], 'ephemeral', { id });
    await call(WORKERS[2], 'ephemeralWrite', { id, key: session, value: 'old', count: 80 });
    await until(() => node.state.get<{ sequence: number }>(id, session)?.sequence === 80);
    await call(WORKERS[2], 'stopEphemeral', { id });
    await call(WORKERS[2], 'ephemeral', { id });
    await call(WORKERS[2], 'ephemeralWrite', { id, key: session, value: 'new', count: 1 });
    await wait(12);
    const retained = node.state.get<{ value: string; sequence: number }>(id, session);

    equal(retained?.value, 'old', 'negative control: a reset logical clock must not overwrite a newer mirrored version');
    await call(WORKERS[2], 'ephemeral', { id: nextId });
    await call(WORKERS[2], 'ephemeralWrite', { id: nextId, key: session, value: 'new', count: 1 });
    await until(() => node.state.get<{ value: string }>(nextId, session)?.value === 'new');
    report('owner_restart', { sameNamespaceRetainedOldState: true, freshIncarnationVisible: true, finding: 'owner identity alone does not restore logical clocks after restart' });
  } finally {
    await call(WORKERS[2], 'stopEphemeral', { id });
    await call(WORKERS[2], 'stopEphemeral', { id: nextId });
  }
});

probe('transport_backlog', async (session) => {
  const count = 12;
  let latest = 0;
  const lag: number[] = [];
  const unsubscribe = node.state.subscribe((change) => {
    if (change.ns !== WORKERS[0] || change.key !== session) { return; }

    const value = fixtureValue<{ sequence: number; tick: number }>(change.value);

    latest = value.sequence;
    lag.push(system.currentTick - value.tick);
  });

  try {
    const write = await call(WORKERS[0], 'publish', { key: session, chars: 120_000, count }, 400);

    await until(() => latest === count, 200);
    assert(typeof write.peakQueue === 'number' && write.peakQueue > 50, 'overload must actually exceed one tick of transport capacity');
    equal(lag.length, count, 'finite overloaded stream must drain completely');
    report('transport_backlog', { chars: 120_000, count, peakQueue: write.peakQueue, maxLagTicks: Math.max(...lag), finding: 'the transport queues excess work; capability publishing needs its own bounds' });
  } finally { unsubscribe(); }
});

probe('durable_checkpoint_storage', async () => {
  const previous = await call<{ schema: number; revision: number } | null>(WORKERS[1], 'loadPersistent');
  const record = { schema: 1, revision: (previous?.revision ?? 0) + 1, checkpoint: { step: 17, value: 42, applied: ['sender:1'], pending: [command(2, 7, 18)] } };

  await call(WORKERS[1], 'savePersistent', { value: record });
  equal(await call(WORKERS[1], 'loadPersistent'), record, 'versioned checkpoint round-trips through native world storage');
  report('persistent_checkpoint', { previousRevision: previous?.revision ?? 0, storedRevision: record.revision, checksum: checksum(record.checkpoint), scope: 'graceful BDS restart; crash durability is not measured' });
});

probe('runtime_cpu_distribution', async () => {
  const iterations = 80_000;
  const samples: Record<string, unknown>[] = [];

  await call(WORKERS[0], 'work', { tick: system.currentTick + 10, tasks: 1, iterations });

  for (let round = 0; round < 4; round++) {
    for (const mode of ['one_callback', 'three_callbacks_one_pack', 'three_packs']) {
      const target = system.currentTick + 15;
      let intervals: WorkInterval[];

      if (mode === 'three_packs') {
        intervals = (await Promise.all(WORKERS.map(worker => call<WorkInterval[]>(worker, 'work', { tick: target, tasks: 1, iterations })))).flat();
      } else {
        intervals = await call<WorkInterval[]>(WORKERS[0], 'work', { tick: target, tasks: mode === 'one_callback' ? 1 : 3, iterations: mode === 'one_callback' ? iterations * 3 : iterations });
      }

      assert(intervals.every(row => row.tick === target), 'all compute callbacks must actually execute on the requested tick');

      for (let i = 0; i < intervals.length; i++) {
        equal(intervals[i].checksum, compute(mode === 'one_callback' ? iterations * 3 : iterations, mode === 'three_packs' ? 1 : i + 1), 'work must execute fully');
      }

      const busyMs = intervals.reduce((sum, row) => sum + row.end - row.start, 0);
      const spanMs = Math.max(...intervals.map(row => row.end)) - Math.min(...intervals.map(row => row.start));

      samples.push({ mode, round, totalIterations: iterations * 3, busyMs, spanMs, overlapMs: Math.max(0, busyMs - spanMs), intervals });
    }
  }

  report('runtime_scheduling', { samples, clockResolutionMs: 1, scope: 'wall-clock intervals on this BDS build; no portable threading guarantee' });
});

probe('worker_cleanup', async () => {
  await Promise.all(WORKERS.map(worker => call(worker, 'reset')));
  const identities = await Promise.all(WORKERS.map(worker => call(worker, 'identity')));

  assert(identities.every(row => row.jobs === 0 && row.sessions === 0), 'all test jobs and simulation sessions must be released');
  report('cleanup', { workers: identities.map(row => ({ id: row.id, jobs: row.jobs, sessions: row.sessions })) });
});
