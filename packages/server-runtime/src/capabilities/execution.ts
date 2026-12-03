import type { CapabilityCommandId, CapabilityContext, CapabilityLimits, CapabilitySpec, CapabilityStep, CapabilityWorker } from './types';
import { copy, isRecord, positive } from './wire';

/** State and replay protection retained together during ownership handover. */
export interface CapabilityCheckpoint {
  hasCheckpoint: boolean;
  checkpoint: unknown;
  clients: [string, number][];
  results: { client: string; sequence: number; fingerprint: string; result: unknown }[];
}

interface ExecutionOptions<C, P, S, R> {
  context: CapabilityContext;
  checkpoint: CapabilityCheckpoint;
  accept: CapabilitySpec<C, P, S, R>['accept'];
  limits: Required<CapabilityLimits>;
}

/** Admission or replay rejection leaves the worker usable. Execution failures pause it. */
export class CapabilityCommandRejected extends Error {}

/** Validate transferred state before installing a local worker. */
export function checkpoint<C, P, S, R>(value: unknown, options: Pick<ExecutionOptions<C, P, S, R>, 'accept' | 'limits'>): CapabilityCheckpoint {
  if (!isRecord(value) || typeof value.hasCheckpoint !== 'boolean' || !('checkpoint' in value)
    || (value.hasCheckpoint && !options.accept.checkpoint(value.checkpoint))
    || !Array.isArray(value.clients) || value.clients.length > options.limits.maxClients
    || !value.clients.every(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && positive(entry[1]))
    || !Array.isArray(value.results) || value.results.length > options.limits.historySize
    || !value.results.every(entry => isRecord(entry) && typeof entry.client === 'string' && positive(entry.sequence) && typeof entry.fingerprint === 'string' && options.accept.result(entry.result))) { throw new Error('invalid capability checkpoint envelope'); }

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Every field and application value is guarded above.
  return copy(value, options.limits.maxPayloadBytes) as unknown as CapabilityCheckpoint;
}

/** Local unit execution. Its caller serializes commands, steps, freeze and disposal. */
export class LocalCapabilityExecution<C, P, S, R> {
  private readonly _clients: Map<string, number>;
  private readonly _results: CapabilityCheckpoint['results'];

  constructor(private readonly _worker: CapabilityWorker<C, P, S, R>, private readonly _options: ExecutionOptions<C, P, S, R>) {
    if (!_worker || !['command', 'checkpoint', 'snapshot', 'stop'].every(name => typeof Reflect.get(_worker, name) === 'function')) { throw new Error('invalid capability worker'); }

    const bundle = checkpoint(_options.checkpoint, _options);

    this._clients = new Map(bundle.clients);
    this._results = bundle.results;
  }

  async command(command: C, id: CapabilityCommandId): Promise<R> {
    const { context, accept, limits } = this._options;

    context.assertActive();

    if (!accept.command(command)) { throw new Error('invalid capability command'); }

    const client = JSON.stringify(id.client);
    const fingerprint = JSON.stringify(command);
    const cached = this._results.find(item => item.client === client && item.sequence === id.sequence);

    if (cached) {
      if (cached.fingerprint !== fingerprint) { throw new CapabilityCommandRejected('command id reused with a different payload'); }

      if (!accept.result(cached.result)) { throw new Error('invalid cached result'); }

      return copy(cached.result, limits.maxPayloadBytes);
    }

    if ((this._clients.get(client) ?? 0) >= id.sequence) { throw new CapabilityCommandRejected('command is stale or its result expired'); }

    if (!this._clients.has(client) && this._clients.size >= limits.maxClients) { throw new CapabilityCommandRejected('capability client budget exceeded'); }

    this._clients.set(client, id.sequence);
    const result = await this._worker.command(command, { ...context, client: copy(id.client, limits.maxPayloadBytes), sequence: id.sequence });

    context.assertActive();

    if (!accept.result(result)) { throw new Error('invalid worker result'); }

    this._results.push(copy({ client, sequence: id.sequence, fingerprint, result }, limits.maxPayloadBytes));

    while (this._results.length > limits.historySize) { this._results.shift(); }

    while (this._results.length > 0) {
      try { copy(this._results, limits.maxPayloadBytes); break; } catch { this._results.shift(); }
    }

    return copy(result, limits.maxPayloadBytes);
  }

  tick(step: CapabilityStep): void {
    const result: unknown = this._worker.tick?.({ ...this._options.context, ...step });

    if (result !== undefined) {
      void Promise.resolve(result).catch(() => {});
      throw new Error('capability tick must be synchronous and return void');
    }
  }

  freeze(): CapabilityCheckpoint {
    const value = this._worker.checkpoint();

    if (!this._options.accept.checkpoint(value)) { throw new Error('invalid worker checkpoint'); }

    return { hasCheckpoint: true, checkpoint: value, clients: [...this._clients], results: [...this._results] };
  }

  snapshot(): S { return this._worker.snapshot(); }
  stop(): void { this._worker.stop(); }
}
