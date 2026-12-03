export const TESTS = [
  'declaration_lifecycle', 'physical_pack_isolation', 'contract_and_worker_compatibility',
  'stable_tie_and_missing_provider', 'startup_election_churn', 'peer_timeout_detection',
  'owner_namespace_enforcement', 'cross_pack_late_snapshot',
  'adoption_tombstones_and_retired_namespace', 'assignment_generation_and_coordinator_term',
  'checkpoint_handover_pending_commands', 'namespace_is_not_a_global_lock',
  'command_order_duplicate_and_late', 'rpc_timeout_does_not_cancel_execution',
  'chunked_checkpoint_roundtrip', 'rpc_latency_and_command_batching',
  'state_stream_1kb_20hz', 'state_stream_10kb_20hz', 'owner_restart_incarnation',
  'transport_backlog', 'durable_checkpoint_storage', 'runtime_cpu_distribution', 'worker_cleanup',
];

export const MEASUREMENTS = [
  'physical_packs', 'election_churn', 'peer_expiry', 'split_authority_negative_control',
  'timeout_semantics', 'checkpoint_roundtrip', 'rpc_latency', 'command_batching',
  'state_20hz_1000', 'state_20hz_10000', 'owner_restart', 'transport_backlog',
  'persistent_checkpoint', 'runtime_scheduling', 'cleanup',
];

/** Reject incomplete, duplicate or unexpected evidence even if GameTest's aggregate is green. */
export function collectEvidence(transcript, summary) {
  const records = transcript.split(/\r?\n/).flatMap(line => {
    const marker = line.indexOf('CAPABILITY_SPIKE ');

    if (marker < 0) { return []; }

    return [JSON.parse(line.slice(marker + 'CAPABILITY_SPIKE '.length))];
  });
  const tests = records.filter(record => record.kind === 'test');
  const measurements = records.filter(record => record.kind === 'measurement');
  const actual = summary.verdicts.map(verdict => verdict.id.toLowerCase()).sort();
  const expected = TESTS.map(name => `capabilities:${name}`).sort();

  if (JSON.stringify(actual) !== JSON.stringify(expected)) { throw new Error('native test IDs differ from the capability suite'); }
  if (summary.infraError || summary.scriptErrors.length || summary.verdicts.some(verdict => verdict.outcome !== 'pass')) {
    throw new Error('native capability suite failed or produced incomplete results');
  }
  if (tests.length !== TESTS.length || TESTS.some(name => tests.filter(record => record.name === name && record.outcome === 'pass').length !== 1)) {
    throw new Error('capability evidence has missing, duplicate or failed test records');
  }
  if (MEASUREMENTS.some(name => !measurements.some(record => record.name === name))) { throw new Error('capability measurements are incomplete'); }
  if (records.some(record => record.kind !== 'test' && record.kind !== 'measurement')) { throw new Error('unknown capability evidence record'); }

  return { tests, measurements };
}

/** Native repeated runs stop and boot the same isolated world between samples. */
export function checkRestart(previous, current) {
  const before = previous.measurements.find(row => row.name === 'persistent_checkpoint');
  const after = current.measurements.find(row => row.name === 'persistent_checkpoint');

  if (after.previousRevision !== before.storedRevision || after.checksum !== before.checksum) {
    throw new Error('checkpoint did not survive the native server restart');
  }
}
