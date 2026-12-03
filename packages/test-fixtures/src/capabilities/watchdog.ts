import { system } from '@minecraft/server';
import { compute } from './workload';

interface Plan {
  id: string;
  mode: 'single' | 'callbacks' | 'packs' | 'sliced';
  iterations: number;
  repeats: number;
  startTick: number;
}

export function startWatchdogProbe(role: string): void {
  const emit = (kind: string, value: object = {}): void => {
    console.warn(`WATCHDOG_PROBE ${JSON.stringify({ kind, role, tick: system.currentTick, at: Date.now(), ...value })}`);
  };

  system.run(() => emit('ready'));
  system.runInterval(() => emit('heartbeat'), 20);
  system.afterEvents.scriptEventReceive.subscribe((event) => {
    if (event.id !== 'watchdog:run') { return; }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Trusted console-controlled fixture input.
    const plan = JSON.parse(event.message) as Plan;

    emit('armed', { id: plan.id, plan });

    if (role === 'observer') { return; }

    const index = ['a', 'b', 'c'].indexOf(role);

    if (plan.mode !== 'packs' && index !== 0) { return; }

    const run = (shards: number[], sample: number): void => {
      const start = Date.now();
      const tick = system.currentTick;

      emit('begin', { id: plan.id, shards, sample });
      const checksums = shards.map(shard => ({ shard, checksum: compute(plan.iterations, shard + 1) }));

      emit('end', { id: plan.id, shards, sample, start, startTick: tick, elapsedMs: Date.now() - start, checksums });
    };

    const schedule = (tick: number, action: () => void): void => {
      system.runTimeout(action, Math.max(1, tick - system.currentTick));
    };

    for (let sample = 0; sample < plan.repeats; sample++) {
      const tick = plan.startTick + sample;

      if (plan.mode === 'single') { schedule(tick, () => run([0, 1, 2], sample)); } else if (plan.mode === 'packs') { schedule(tick, () => run([index], sample)); } else {
        for (let shard = 0; shard < 3; shard++) {
          schedule(tick + (plan.mode === 'sliced' ? shard : 0), () => run([shard], sample));
        }
      }
    }
  });
}
