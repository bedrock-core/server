import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixtures } from './test-fixtures.ts';
import { createJiti } from 'jiti';
import { collectEvidence, checkRestart, TESTS } from './capability-spikes-report.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = path.join(root, '.bds/capabilities');

async function json(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

await mkdir(artifacts, { recursive: true });
const build = await buildFixtures('capability-spikes');
const hashes = {};

for (const output of Object.values(build.outputPaths)) {
  const role = path.basename(output);
  const script = await readFile(path.join(output, 'scripts/main.js'));

  hashes[role] = createHash('sha256').update(script).digest('hex');
  const imports = script.toString().match(/from ["']@minecraft\/[^"']+["']/g) ?? [];

  if (role !== 'controller' && imports.some(value => value.includes('server-gametest'))) { throw new Error('GameTest module leaked into a worker'); }
}

console.log(`Built four physical capability packs from ${root}`);

if (!process.argv.includes('--build-only')) {
  // Reuse a read-only BDS cache, while provisioning and running only in this worktree's .bds.
  const common = execFileSync('git', ['-c', `safe.directory=${root}`, '-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const primary = path.dirname(path.resolve(root, common));
  const config = JSON.parse(await readFile(path.join(root, 'bds-runner.json'), 'utf8'));
  const cached = path.join(primary, '.bds/cache', config.version, process.platform === 'win32' ? 'win32-x64' : 'linux-x64');

  if (!process.env.BC_BDS_PATH && existsSync(path.join(cached, process.platform === 'win32' ? 'bedrock_server.exe' : 'bedrock_server'))) { process.env.BC_BDS_PATH = cached; }

  process.env.BC_BDS_HOME = path.join(root, '.bds');
  process.chdir(root);
  const jiti = createJiti(import.meta.url);
  const { runGameTests, BdsServer, parseReport, summarise, resolveBds, serverDir } = await jiti.import('@bedrock-core/bds-runner');
  const runsArg = process.argv.find(arg => arg.startsWith('--runs='));
  const runs = runsArg ? Number(runsArg.slice(7)) : 1;

  if (!Number.isInteger(runs) || runs < 1 || runs > 10) { throw new Error('--runs must be an integer from 1 through 10'); }

  const results = [];

  async function restartWithoutReset(index) {
    const resolved = await resolveBds({ version: config.version, channel: config.channel, offline: Boolean(process.env.BC_BDS_PATH) });
    const directory = serverDir(resolved.source === 'env' ? path.basename(resolved.dir) : resolved.version);
    const logFile = path.join(root, '.bds/logs', `${new Date().toISOString().replace(/[:.]/g, '-')}-capabilities-restart-${index}.log`);
    const server = new BdsServer({ serverDir: directory, logFile, echo: false });
    const start = Date.now();

    try {
      await server.start();
      await server.waitForReady();
      server.send('gamerule sendcommandfeedback true');
      server.send(`tickingarea add 0 -64 0 128 120 128 cap_restart_${index} true`);
      server.send('execute in overworld positioned 8 -60 8 run gametest runset capabilities');

      for (;;) {
        const report = parseReport(server.transcript);
        const summary = summarise(report);

        if (summary.scriptErrors.length) { throw new Error(`uncaught script error during restart: ${summary.scriptErrors.join('; ')}`); }
        if (report.passed.length + report.failed.length === TESTS.length) {
          return { summary, transcript: server.transcript, logFile, durationMs: Date.now() - start };
        }
        if (server.exited || Date.now() - start > 8 * 60_000) { throw new Error(`restart suite did not finish; transcript: ${logFile}`); }

        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } finally { await server.dispose(); }
  }

  for (let index = 0; index < runs; index++) {
    // runGameTests clears the world database. Only the first pass uses that reset;
    // repeated passes boot the same database to verify native checkpoint persistence.
    const result = index > 0 ? await restartWithoutReset(index) : await runGameTests({
      packsDirs: Object.values(build.outputPaths), tag: 'capabilities', expectRegistered: TESTS.length,
      levelName: 'capability-spikes', port: 19148, idleMs: 60_000, wallMs: 8 * 60_000,
      watchdogHangMs: 10_000, echo: false, onProgress: message => console.log(message),
    });
    let evidence;

    try { evidence = collectEvidence(result.transcript, result.summary); } catch (error) {
      await json(path.join(artifacts, 'failed-run.json'), { bdsVersion: result.bdsVersion, summary: result.summary, logFile: result.logFile });
      throw new Error(`${String(error)}; transcript: ${result.logFile}`);
    }

    const actualVersion = /\bVersion:\s*([\d.]+)/.exec(result.transcript)?.[1];

    if (actualVersion !== config.version) { throw new Error(`expected BDS ${config.version}, observed ${String(actualVersion)}`); }

    const record = { run: index + 1, bdsVersion: actualVersion, durationMs: result.durationMs, hashes, logFile: result.logFile, summary: result.summary, ...evidence };

    if (results.length > 0) { checkRestart(results.at(-1), record); }

    results.push(record);
    await json(path.join(artifacts, `run-${index + 1}.json`), record);
    await json(path.join(artifacts, 'latest.json'), { runs: results });
    console.log(`Capability run ${index + 1}: ${result.summary.passed}/${TESTS.length} native GameTests passed; evidence: ${path.join(artifacts, 'latest.json')}`);
  }
}
