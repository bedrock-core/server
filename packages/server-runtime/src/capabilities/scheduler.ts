export interface CapabilityTask { key: string; run(): void }

/** Stable queue positions preserve service when asynchronous units enter and leave the ready set. */
export class CapabilityTaskQueue {
  private _order: string[] = [];

  run(tasks: readonly CapabilityTask[], budgetMs: number, now: () => number = Date.now): { elapsedMs: number; executed: number; deferred: number } {
    const start = now();
    const ready = new Map(tasks.map(task => [task.key, task]));

    this._order = this._order.filter(key => ready.has(key));
    const queued = new Set(this._order);

    for (const key of ready.keys()) { if (!queued.has(key)) { this._order.push(key); } }

    let executed = 0;

    while (executed < ready.size && (executed === 0 || now() - start < budgetMs)) {
      const key = this._order[executed];

      ready.get(key)!.run();
      executed++;
    }

    this._order = [...this._order.slice(executed), ...this._order.slice(0, executed)];

    return { elapsedMs: Math.max(0, now() - start), executed, deferred: ready.size - executed };
  }
}
