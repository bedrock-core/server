import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixtures } from './test-fixtures.ts';
import { loadBdsRunner } from './bds-runner-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidence = path.join(root, '.bds/capability-runtime-evidence');
const json = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
const names = [
  'compatible_election_and_physical_realms', 'default_worker_commands_and_local_mirror',
  'shared_owner_and_stale_generation', 'bounded_payloads_and_input_guards',
  'chunked_unicode_checkpoint_and_publication', 'timeout_retry_deduplicates_remote_execution',
  'owner_withdrawal_requires_explicit_rebuild', 'standby_withdrawal_keeps_elected_work_active',
  'teardown_releases_workers_and_missing_provider',
];

await mkdir(evidence, { recursive: true });
const built = await buildFixtures('capability-runtime', '1.26.60');
const hashes = Object.fromEntries(await Promise.all(Object.values(built.outputPaths).map(async folder => [path.basename(folder), createHash('sha256').update(await readFile(path.join(folder, 'scripts/main.js'))).digest('hex')])));

if (!process.argv.includes('--build-only')) {
  const expectedVersion = '1.26.60.30';

  process.chdir(root);
  const { runGameTests, parseReport } = await loadBdsRunner();
  const result = await runGameTests({ bdsVersion: expectedVersion, bdsChannel: 'preview', packsDirs: Object.values(built.outputPaths), tag: 'capability_runtime', expectRegistered: names.length, instance: 'capability-runtime', levelName: 'capability-runtime', port: 19152, watchdogHangMs: 10_000, idleMs: 45_000, wallMs: 3 * 60_000, echo: false, onProgress: message => console.log(message) });
  const report = parseReport(result.transcript);
  const markers = result.transcript.split(/\r?\n/).flatMap(line => {
    const match = /CAPABILITY_RUNTIME (\{.*\})/.exec(line);

    return match ? [JSON.parse(match[1])] : [];
  });
  const versionMatch = /\bVersion:\s*([\d.]+)(?:-beta(\d+))?/.exec(result.transcript);
  const version = versionMatch?.[2] ? `${versionMatch[1]}.${versionMatch[2]}` : versionMatch?.[1];
  const valid = version === expectedVersion && result.summary.passed === names.length && result.summary.failed === 0 && result.summary.scriptErrors.length === 0
    && report.passed.length === names.length && names.every(name => report.passed.includes(`capability_runtime:${name}`))
    && markers.length === names.length && names.every(name => markers.filter(marker => marker.test === name && marker.passed === true).length === 1);

  await json(path.join(evidence, 'latest.json'), { valid, bdsVersion: version, hashes, summary: result.summary, markers, logFile: result.logFile });
  if (!valid) { throw new Error(`capability native acceptance failed; transcript: ${result.logFile}`); }

  console.log(`Capability runtime: ${names.length}/${names.length} native GameTests passed; evidence: ${path.join(evidence, 'latest.json')}`);
}
