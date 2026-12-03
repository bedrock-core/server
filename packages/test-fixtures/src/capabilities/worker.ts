import { system, world } from '@minecraft/server';
import { Runtime, type Declaration } from '@bedrock-core/server-runtime';
import { SyncNode } from '@bedrock-core/sync';
import {
  CONTROLLER, METHOD, OFFERS_KEY, WORKERS, checksum, compute, elect, sameAssignment, fixtureValue,
  type Assignment, type Checkpoint, type Command, type Offer, type WorkInterval,
} from './protocol';

interface Session {
  assignment: Assignment;
  frozen: boolean;
  checkpoint: Checkpoint;
}

interface Request {
  op: string;
  session?: string;
  assignment: Assignment;
  command: Command;
  commands: Command[];
  ns: string;
  id: string;
  key: string;
  value: unknown;
  offers: Offer[];
  contract: number;
  engine?: string;
  ticks: number;
  count: number;
  chars: number;
  step: number;
  tick: number;
  tasks: number;
  iterations: number;
  checkpoint?: Checkpoint;
}

export function startWorker(id: typeof WORKERS[number]): void {
  const sessions = new Map<string, Session>();
  const ephemeral = new Map<string, SyncNode>();
  const jobs = new Set<number>();
  const heap = globalThis as typeof globalThis & { capabilityProbeRealm?: string };

  heap.capabilityProbeRealm = id;
  const runtime = new Runtime();
  let installed = 0;
  let stopped = 0;
  let delayedEffects = 0;
  const declaration: Declaration<{ realm: string }> = {
    install: () => {
      installed++;

      return { value: { realm: id }, stop: (): void => { stopped++; } };
    },
  };
  const declared = runtime.register({
    manifest: { format_version: 3, namespace: 'cap_' + (id.slice(4)), header: { name: id, version: '1.0.0' }, modules: [] },
    probe: declaration,
  });
  const node = runtime.capabilities.node;

  function offers(): { worker: string; offers: Offer[] }[] {
    return WORKERS.filter(worker => worker === id || runtime.registry.has(worker))
      .map(worker => ({ worker, offers: node.state.get<Offer[]>(worker, OFFERS_KEY) ?? [] }));
  }

  function schedule<T>(ticks: number, action: () => T): Promise<T> {
    return new Promise((resolve, reject) => {
      const handle = system.runTimeout(() => {
        jobs.delete(handle);

        try { resolve(action()); } catch (error) { reject(error); }
      }, Math.max(1, ticks));

      jobs.add(handle);
    });
  }

  function getSession(name: string | undefined): Session {
    const session = sessions.get(name ?? '');

    if (!session) { throw new Error(`unknown session ${String(name)}`); }

    return session;
  }

  function command(request: Request): { accepted: boolean; reason?: string } {
    const session = getSession(request.session);

    if (!sameAssignment(session.assignment, request.assignment)) { return { accepted: false, reason: 'assignment' }; }

    if (session.assignment.worker !== id || session.frozen) { return { accepted: false, reason: 'frozen' }; }

    const cmd = request.command;
    const key = `${cmd.sender}:${cmd.sequence}`;

    if (session.checkpoint.applied.includes(key) || session.checkpoint.pending.some(c => `${c.sender}:${c.sequence}` === key)) {
      return { accepted: false, reason: 'duplicate' };
    }

    if (cmd.step <= session.checkpoint.step) { return { accepted: false, reason: 'late' }; }

    session.checkpoint.pending.push(cmd);

    return { accepted: true };
  }

  const handler = async (request: Request, from: string): Promise<unknown> => {
    if (from !== CONTROLLER) { throw new Error('probe control is restricted to its controller'); }

    switch (request.op) {
      case 'identity': return { id, instance: node.bus.instanceId, heap: heap.capabilityProbeRealm, installed, declared: declared.probe, stopped, jobs: jobs.size, sessions: sessions.size };

      case 'lifecycle': {
        const local = new Runtime();
        let installs = 0;
        let stops = 0;
        const result = local.register({
          manifest: { format_version: 3, namespace: 'cap_' + (`${id.slice(4)}_lifecycle`), header: { name: 'Lifecycle probe', version: '1.0.0' }, modules: [] },
          probe: { install: () => {
            installs++;

            return { value: 42, stop: (): void => { stops++; } };
          } },
        });

        const value = result.probe;

        local.stop();
        local.stop();

        return { installs, stops, value };
      }

      case 'offers':
        node.state.set(id, OFFERS_KEY, request.offers);

        return true;
      case 'elect': return elect(offers(), request.id, request.contract, request.engine) ?? null;
      case 'write':
        node.state.set((request.ns as string | undefined) ?? id, request.key, request.value);

        return { droppedForeign: node.state.droppedForeign };
      case 'delete': node.state.delete(id, request.key);

        return true;
      case 'read': return node.state.get(request.ns, request.key) ?? null;
      case 'snapshot': return node.state.snapshot(request.ns);

      case 'adopt': {
        const entries = node.state.snapshot(request.ns);

        for (const entry of entries) {
          if (entry.del) { node.state.delete(id, entry.k); } else { node.state.set(id, entry.k, entry.v); }
        }

        return entries.length;
      }

      case 'ephemeral': {
        const peerId = request.id;
        const peer = new SyncNode({ id: peerId, meta: { probe: true } });

        peer.start();
        ephemeral.set(peerId, peer);

        return peer.bus.instanceId;
      }

      case 'stopEphemeral': ephemeral.get(request.id)?.stop(); ephemeral.delete(request.id);

        return true;

      case 'ephemeralWrite': {
        const peer = ephemeral.get(request.id);

        if (!peer) { throw new Error('ephemeral peer does not exist'); }

        for (let i = 1; i <= request.count; i++) { peer.state.set(peer.id, request.key, { value: request.value, sequence: i }); }

        return true;
      }

      case 'lateMirror': {
        const mirror = new SyncNode({ id: request.id });

        mirror.start();

        return schedule(15, () => {
          const entries = mirror.state.snapshot(request.ns);

          mirror.stop();

          return entries;
        });
      }

      case 'delay': return schedule(request.ticks, () => ({ assignment: request.assignment, tick: system.currentTick }));
      case 'delayedEffect': return schedule(request.ticks, () => ({ effects: ++delayedEffects }));
      case 'effects': return delayedEffects;

      case 'loadPersistent': {
        const value = world.getDynamicProperty('capability_probe:checkpoint');

        return typeof value === 'string' ? JSON.parse(value) as unknown : null;
      }

      case 'savePersistent':
        world.setDynamicProperty('capability_probe:checkpoint', JSON.stringify(request.value));

        return true;

      case 'echo': return { tick: system.currentTick, checksum: checksum(request.value), chars: JSON.stringify(request.value).length };

      case 'open': {
        const assignment = request.assignment;

        if (assignment.worker !== id) { throw new Error('assignment targets another worker'); }

        sessions.set(request.session!, {
          assignment,
          frozen: false,
          checkpoint: request.checkpoint ?? { step: 0, value: 0, applied: [], pending: [] },
        });

        return true;
      }

      case 'command': return command(request);
      case 'commands': return (request.commands).map(cmd => command({ ...request, command: cmd }));

      case 'commit': {
        const session = getSession(request.session);

        if (!sameAssignment(session.assignment, request.assignment) || session.frozen) { throw new Error('inactive assignment'); }

        const step = request.step;

        if (step <= session.checkpoint.step) { throw new Error('step must advance'); }

        const due = session.checkpoint.pending.filter(c => c.step <= step)
          .sort((a, b) => a.step - b.step || (a.sender < b.sender ? -1 : a.sender > b.sender ? 1 : a.sequence - b.sequence));

        for (const cmd of due) {
          session.checkpoint.value += cmd.amount;
          session.checkpoint.applied.push(`${cmd.sender}:${cmd.sequence}`);
        }

        session.checkpoint.pending = session.checkpoint.pending.filter(c => c.step > step);
        session.checkpoint.step = step;

        return session.checkpoint;
      }

      case 'freeze': {
        const session = getSession(request.session);

        session.frozen = true;

        return session.checkpoint;
      }

      case 'close': sessions.delete(request.session!);

        return true;

      case 'publish': {
        const count = request.count;
        const padding = 'x'.repeat(request.chars);
        const key = request.key;
        let sent = 0;
        let totalMs = 0;
        let peakQueue = 0;

        return new Promise((resolve) => {
          const handle = system.runInterval(() => {
            const start = Date.now();

            node.state.set(id, key, { sequence: ++sent, tick: system.currentTick, padding });
            totalMs += Date.now() - start;
            peakQueue = Math.max(peakQueue, node.bus.queueSize);

            if (sent === count) {
              system.clearRun(handle);
              jobs.delete(handle);
              resolve({ id, sent, totalMs, peakQueue });
            }
          }, 1);

          jobs.add(handle);
        });
      }

      case 'work': {
        const target = request.tick;
        const tasks = request.tasks;
        const iterations = request.iterations;

        return Promise.all(Array.from({ length: tasks }, (_, index) => schedule(target - system.currentTick, (): WorkInterval => {
          const start = Date.now();
          const sum = compute(iterations, index + 1);

          return { worker: id, tick: system.currentTick, start, end: Date.now(), checksum: sum };
        })));
      }

      case 'reset':
        for (const handle of jobs) { system.clearRun(handle); }

        jobs.clear();

        for (const peer of ephemeral.values()) { peer.stop(); }

        ephemeral.clear();
        sessions.clear();

        return true;
      default: throw new Error(`unknown probe operation ${request.op}`);
    }
  };

  node.rpc.onRequest(METHOD, (params, from) => handler(fixtureValue<Request>(params), from));
  node.state.set(id, OFFERS_KEY, [] satisfies Offer[]);
}
