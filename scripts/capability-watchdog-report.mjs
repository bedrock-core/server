export function eventsFrom(transcript) {
  return transcript.split(/\r?\n/).flatMap(line => {
    const match = /WATCHDOG_PROBE (\{.*\})/.exec(line);

    return match ? [JSON.parse(match[1])] : [];
  });
}

export function inspectCase(transcript, plan, expectedChecksums) {
  const events = eventsFrom(transcript);
  const begins = events.filter(event => event.id === plan.id && event.kind === 'begin');
  const ends = events.filter(event => event.id === plan.id && event.kind === 'end');
  const completed = new Map();

  for (const end of ends) {
    if (end.tick !== end.startTick) { throw new Error('work yielded during a measured callback'); }
    if (!Number.isInteger(end.sample) || end.sample < 0 || end.sample >= plan.repeats) { throw new Error('unexpected sample'); }
    for (const result of end.checksums) {
      const key = `${end.sample}:${result.shard}`;
      const role = plan.mode === 'packs' ? ['a', 'b', 'c'][result.shard] : 'a';
      const tick = plan.startTick + end.sample + (plan.mode === 'sliced' ? result.shard : 0);

      if (![0, 1, 2].includes(result.shard) || end.role !== role) { throw new Error(`incorrect shard owner ${key}`); }
      if (end.startTick !== tick) { throw new Error(`incorrect execution tick ${key}`); }
      if (completed.has(key)) { throw new Error(`duplicate work ${key}`); }
      if (result.checksum !== expectedChecksums[result.shard]) { throw new Error(`incorrect checksum ${key}`); }

      completed.set(key, end);
    }
  }

  const warnings = transcript.split(/\r?\n/).filter(line => /\[Watchdog\]/i.test(line));
  const critical = warnings.filter(line => /hang detected|critical|terminat|shut.*down/i.test(line));
  const interrupted = transcript.split(/\r?\n/).filter(line => /InternalError: interrupted/.test(line));
  const shutdownRequested = /Watchdog shutting down server/.test(transcript);
  const unexpectedErrors = transcript.split(/\r?\n/).filter(line => /ERROR\]\s*\[Scripting\]/.test(line) && !/\[Watchdog\]|InternalError: interrupted/.test(line));
  const first = Math.min(...begins.map(event => event.at));
  const last = Math.max(...ends.map(event => event.at), ...events.filter(event => event.id === plan.id).map(event => event.at));
  const heartbeats = events.filter(event => event.kind === 'heartbeat');
  const observed = heartbeats.filter(event => event.role === 'observer');
  const gaps = observed.slice(1).map((event, index) => ({ ms: event.at - observed[index].at, ticks: event.tick - observed[index].tick }));
  const callbacksMs = ends.map(event => event.elapsedMs);
  const sampleTicks = Array.from({ length: plan.repeats }, (_, sample) => [...new Set(ends.filter(event => event.sample === sample).map(event => event.startTick))]);
  const expected = plan.repeats * 3;

  return {
    plan, completedShards: completed.size, expectedShards: expected, complete: completed.size === expected,
    warnings, critical, interrupted, shutdownRequested, unexpectedErrors, begins, ends, sampleTicks,
    callbackMs: callbacksMs.length ? { min: Math.min(...callbacksMs), max: Math.max(...callbacksMs), mean: callbacksMs.reduce((a, b) => a + b, 0) / callbacksMs.length } : null,
    observerMaxHeartbeatGap: gaps.length ? gaps.reduce((a, b) => a.ms > b.ms ? a : b) : null,
    observerHeartbeatsDuringWork: observed.filter(event => event.at > first && event.at < last).length,
    heartbeatsAfterLastWorkMarker: Object.fromEntries(['observer', 'a', 'b', 'c'].map(role => [role, heartbeats.filter(event => event.role === role && event.at > last).length])),
  };
}

/** A comparison is valid only when layouts use the same finite operation counts. */
export function compareWorkloads(records) {
  return Object.fromEntries(['slow', 'spike', 'hang'].flatMap(group => {
    const ids = group === 'hang' ? ['hang-single-shutdown', 'hang-callbacks', 'hang-packs'] : [`${group}-single`, `${group}-callbacks`, `${group}-packs`];
    const rows = ids.map(id => records.find(record => record.plan.id === id));

    if (rows.some(row => !row)) { return []; }
    if (rows.some(row => row.plan.iterations !== rows[0].plan.iterations || row.plan.repeats !== rows[0].plan.repeats)) { throw new Error(`unequal workload in ${group} comparison`); }

    return [[group, {
      iterationsPerShard: rows[0].plan.iterations, repeats: rows[0].plan.repeats,
      layouts: rows.map(row => ({ id: row.plan.id, completed: row.complete, watchdogLines: row.warnings.length, criticalLines: row.critical.length, shutdownRequested: row.shutdownRequested, processExited: row.exitedBeforeHarnessStop })),
    }]];
  }));
}
