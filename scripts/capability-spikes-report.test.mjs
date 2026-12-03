import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectEvidence, checkRestart, TESTS, MEASUREMENTS } from './capability-spikes-report.mjs';

function fixture() {
  const records = [
    ...TESTS.map(name => ({ kind: 'test', name, outcome: 'pass' })),
    ...MEASUREMENTS.map(name => ({ kind: 'measurement', name })),
  ];
  const summary = { verdicts: TESTS.map(name => ({ id: `capabilities:${name}`, outcome: 'pass' })), infraError: null, scriptErrors: [] };

  return { records, summary };
}

function transcript(records) {
  return records.map(record => `[Scripting] CAPABILITY_SPIKE ${JSON.stringify(record)}`).join('\n');
}

test('accepts exact native verdicts with their complete evidence', () => {
  const { records, summary } = fixture();

  assert.equal(collectEvidence(transcript(records), summary).tests.length, TESTS.length);
});

test('rejects a missing native test even when aggregate counts look green', () => {
  const { records, summary } = fixture();

  summary.verdicts.pop();
  assert.throws(() => collectEvidence(transcript(records), summary), /test IDs/);
});

test('rejects unexpected native tests', () => {
  const { records, summary } = fixture();

  summary.verdicts[0].id = 'capabilities:unexpected';
  assert.throws(() => collectEvidence(transcript(records), summary), /test IDs/);
});

test('rejects missing measurements and duplicate test markers', () => {
  const { records, summary } = fixture();

  assert.throws(() => collectEvidence(transcript(records.slice(0, -1)), summary), /measurements/);
  assert.throws(() => collectEvidence(transcript([...records, records[0]]), summary), /duplicate/);
});

test('rejects uncaught script errors and malformed evidence', () => {
  const { records, summary } = fixture();

  assert.throws(() => collectEvidence(transcript(records), { ...summary, scriptErrors: ['uncaught error'] }), /failed/);
  assert.throws(() => collectEvidence(`${transcript(records)}\nCAPABILITY_SPIKE {`, summary), SyntaxError);
});

test('requires checkpoint continuity across a native restart', () => {
  const before = { measurements: [{ name: 'persistent_checkpoint', storedRevision: 4, checksum: 42 }] };
  const after = { measurements: [{ name: 'persistent_checkpoint', previousRevision: 4, checksum: 42 }] };

  assert.doesNotThrow(() => checkRestart(before, after));
  assert.throws(() => checkRestart(before, { measurements: [{ name: 'persistent_checkpoint', previousRevision: 0, checksum: 42 }] }), /restart/);
});
