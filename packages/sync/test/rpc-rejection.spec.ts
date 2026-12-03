import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bus, EnvelopeHandler, SendOptions } from '../src/bus';
import type { Envelope } from '../src/envelope';
import { PROTOCOL_MAX } from '../src/constants';

vi.mock('@minecraft/server', () => ({ system: { runTimeout: vi.fn(() => 1), clearRun: vi.fn() } }));
const { Rpc } = await import('../src/rpc');
const running: InstanceType<typeof Rpc>[] = [];

afterEach(() => { for (const rpc of running.splice(0)) { rpc.stop(); } });

function pair(): [InstanceType<typeof Rpc>, InstanceType<typeof Rpc>] {
  const nodes = new Map<string, Map<string, Set<EnvelopeHandler>>>();
  let sequence = 0;

  const create = (id: string): InstanceType<typeof Rpc> => {
    const handlers = new Map<string, Set<EnvelopeHandler>>();

    nodes.set(id, handlers);
    const bus = {
      on(type: string, handler: EnvelopeHandler): () => void {
        const listeners = handlers.get(type) ?? new Set<EnvelopeHandler>();

        handlers.set(type, listeners);
        listeners.add(handler);

        return () => { listeners.delete(handler); };
      },
      send(options: SendOptions): string {
        const envelope: Envelope = { v: PROTOCOL_MAX, src: id, iid: `${id}-instance`, mid: String(++sequence), ...options };

        queueMicrotask(() => { for (const handler of nodes.get(options.dst!)?.get(options.type) ?? []) { handler(envelope); } });

        return envelope.mid;
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The fake supplies only the transport surface used by Rpc.
    const rpc = new Rpc(bus as unknown as Bus);

    rpc.start();
    running.push(rpc);

    return rpc;
  };

  return [create('a'), create('b')];
}

describe('RPC rejection handling', () => {
  it.each(['synchronous', 'asynchronous'])('returns a %s failure as a rejected request and keeps serving', async (kind) => {
    const [client, server] = pair();
    let called = false;

    server.onRequest('denied', kind === 'synchronous'
      ? (): never => { called = true; throw Error('denied'); }
      : async (): Promise<never> => { called = true; throw Error('denied'); });
    server.onRequest('healthy', () => 'ready');
    const request = client.request('b', 'denied');

    expect(called).toBe(false);
    await expect(request).rejects.toThrow('denied');
    expect(called).toBe(true);
    await expect(client.request('b', 'healthy')).resolves.toBe('ready');
  });
});
