import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixtures } from './test-fixtures.ts';
import { compute } from '../packages/test-fixtures/src/capabilities/workload.ts';
import { createJiti } from 'jiti';
import { eventsFrom, inspectCase, compareWorkloads } from './capability-watchdog-report.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidenceRoot = path.join(root, '.bds/watchdog-evidence');
const artifacts = path.join(evidenceRoot, new Date().toISOString().replace(/[:.]/g, '-'));
const roles = ['observer', 'a', 'b', 'c'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
const jiti = createJiti(import.meta.url);
await mkdir(artifacts, { recursive: true });
const build = await buildFixtures('watchdog');
const hashes = Object.fromEntries(await Promise.all(Object.values(build.outputPaths).map(async directory => [path.basename(directory), createHash('sha256').update(await readFile(path.join(directory, 'scripts/main.js'))).digest('hex')])));

if (process.argv.includes('--build-only')) { console.log('Built four physical watchdog packs'); }
else {
  const config = JSON.parse(await readFile(path.join(root, 'bds-runner.json'), 'utf8'));
  const common = execFileSync('git', ['-c', `safe.directory=${root}`, '-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const primary = path.dirname(path.resolve(root, common));
  const cached = path.join(primary, '.bds/cache', config.version, process.platform === 'win32' ? 'win32-x64' : 'linux-x64');

  if (!process.env.BC_BDS_PATH && existsSync(cached)) { process.env.BC_BDS_PATH = cached; }

  process.env.BC_BDS_HOME = path.join(root, '.bds/watchdog');
  process.chdir(root);
  const { runGameTests, BdsServer, renderServerProperties, resolveBds, serverDir } = await jiti.import('@bedrock-core/bds-runner');
  const settings = {
    'script-watchdog-enable': true, 'script-watchdog-enable-exception-handling': true,
    'script-watchdog-enable-shutdown': true, 'script-watchdog-hang-exception': true,
    'script-watchdog-hang-threshold': 10_000, 'script-watchdog-spike-threshold': 100,
    'script-watchdog-slow-threshold': 10,
  };
  const bootstrap = await runGameTests({
    packsDirs: Object.values(build.outputPaths), tag: 'watchdog_fixture', expectRegistered: 1,
    levelName: 'watchdog-spikes', port: 19150, watchdogHangMs: 10_000, properties: settings,
    echo: false, idleMs: 30_000, wallMs: 90_000, onProgress: message => console.log(message),
  });

  if (bootstrap.summary.passed !== 1 || bootstrap.summary.failed || bootstrap.summary.scriptErrors.length) { throw new Error(`watchdog fixture bootstrap failed: ${bootstrap.logFile}`); }

  const resolved = await resolveBds({ version: config.version, channel: config.channel, offline: Boolean(process.env.BC_BDS_PATH) });
  const directory = serverDir(resolved.source === 'env' ? path.basename(resolved.dir) : resolved.version);
  const records = [];

  async function runCase(id, mode, iterations, repeats, shutdown = true) {
    const properties = { ...settings, 'script-watchdog-enable-shutdown': shutdown };

    await writeFile(path.join(directory, 'server.properties'), renderServerProperties({ levelName: 'watchdog-spikes', port: 19150, portV6: 19151, watchdogHangMs: 10_000, lanVisible: false, overrides: properties }));
    const logFile = path.join(artifacts, `${id}.log`);
    const server = new BdsServer({ serverDir: directory, logFile, echo: false });
    let record;

    console.log(`Watchdog ${id}: ${mode}, ${iterations} iterations/shard x 3 x ${repeats} samples, shutdown=${shutdown}`);
    try {
      await server.start();
      await server.waitForReady();
      const readyDeadline = Date.now() + 20_000;
      let observer;

      while (!observer || roles.some(role => !eventsFrom(server.transcript).some(event => event.kind === 'ready' && event.role === role))) {
        observer = eventsFrom(server.transcript).findLast(event => event.kind === 'heartbeat' && event.role === 'observer');
        if (server.exited || Date.now() > readyDeadline) { throw new Error(`four script realms did not become ready: ${logFile}`); }

        await sleep(100);
      }

      const actualVersion = /\bVersion:\s*([\d.]+)/.exec(server.transcript)?.[1];

      if (actualVersion !== config.version) { throw new Error(`unexpected BDS version ${actualVersion}`); }

      const plan = { id, mode, iterations, repeats, startTick: observer.tick + 40 };
      const checksums = [1, 2, 3].map(seed => compute(iterations, seed));
      const start = Date.now();
      let finishedAt;
      let harnessTimeout = false;

      server.send(`scriptevent watchdog:run ${JSON.stringify(plan)}`);
      for (;;) {
        const evidence = inspectCase(server.transcript, plan, checksums);

        if (server.exited) { break; }
        // A watchdog shutdown request can be waiting for another pack's callback to return.
        // Observe the actual exit rather than mistaking the harness's later stop for it.
        if (!(evidence.critical.length && shutdown) && (evidence.complete || evidence.critical.length) && finishedAt === undefined) { finishedAt = Date.now(); }
        if (evidence.critical.length && shutdown) { finishedAt = undefined; }
        if (finishedAt !== undefined && Date.now() - finishedAt >= 3500) { break; }
        if (Date.now() - start > 75_000) { harnessTimeout = true; break; }

        await sleep(100);
      }

      record = { ...inspectCase(server.transcript, plan, checksums), bdsVersion: actualVersion, properties, hashes, logFile, elapsedMs: Date.now() - start, exitedBeforeHarnessStop: server.exited, harnessTimeout };
      if (eventsFrom(server.transcript).filter(event => event.kind === 'armed' && event.id === id).length !== 4) { throw new Error(`not all four packs armed: ${logFile}`); }
    } finally { await server.dispose(); }

    await json(path.join(artifacts, `${id}.json`), record);
    records.push(record);
    await json(path.join(artifacts, 'latest.json'), { bdsVersion: config.version, records });
    await json(path.join(evidenceRoot, 'latest.json'), { bdsVersion: config.version, artifacts, records });
    console.log(`${id}: ${record.completedShards}/${record.expectedShards} shards, ${record.warnings.length} watchdog lines, ${record.critical.length} critical, exited=${record.exitedBeforeHarnessStop}, callback=${JSON.stringify(record.callbackMs)}`);
    if (record.unexpectedErrors.length || (record.interrupted.length && !record.critical.length)) { throw new Error(`unexpected script exception: ${logFile}`); }
    if (record.harnessTimeout) { throw new Error(`external safety timeout: ${logFile}`); }

    return record;
  }

  // Calibrate once; every comparison thereafter uses exactly the same finite operation counts.
  const calibration = await runCase('calibration', 'packs', 100_000, 4);
  const msPerIteration = calibration.ends.reduce((sum, event) => sum + event.elapsedMs, 0) / (calibration.ends.length * 100_000);

  if (!(msPerIteration > 0)) { throw new Error('CPU calibration was below timer resolution'); }

  const loads = { slow: Math.ceil(6 / msPerIteration), spike: Math.ceil(60 / msPerIteration), hang: Math.ceil(4500 / msPerIteration), heavier: Math.ceil(13_500 / msPerIteration) };

  await json(path.join(artifacts, 'calibration.json'), { msPerIteration, loads });
  const select = process.argv.find(arg => arg.startsWith('--only='))?.slice(7);
  const cases = [
    ['slow-single', 'single', loads.slow, 220], ['slow-callbacks', 'callbacks', loads.slow, 220], ['slow-packs', 'packs', loads.slow, 220],
    ['spike-single', 'single', loads.spike, 1], ['spike-callbacks', 'callbacks', loads.spike, 1], ['spike-packs', 'packs', loads.spike, 1],
    ['hang-single-isolation', 'single', loads.hang, 1, false],
    ['hang-single-shutdown', 'single', loads.hang, 1], ['hang-callbacks', 'callbacks', loads.hang, 1], ['hang-packs', 'packs', loads.hang, 1], ['hang-sliced', 'sliced', loads.hang, 1],
    ['heavier-packs', 'packs', loads.heavier, 1],
  ];

  for (const args of cases) {
    if (!select || args[0].startsWith(select)) { await runCase(...args); }
  }

  if (records.length !== 1 + cases.filter(args => !select || args[0].startsWith(select)).length) { throw new Error('missing watchdog scenario'); }

  await json(path.join(artifacts, 'comparisons.json'), compareWorkloads(records));
  console.log(`Watchdog evidence: ${path.join(artifacts, 'latest.json')}`);
}
