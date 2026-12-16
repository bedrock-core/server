import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../packages/test-fixtures/', import.meta.url));

async function run(command: 'build' | 'watch', profile: string): Promise<string> {
  const cli = process.env.BC_BUILDER_ROOT
    ? path.resolve(process.env.BC_BUILDER_ROOT, 'src/cli.ts')
    : createRequire(import.meta.url).resolve('@bedrock-core/builder').replace(/index\.(ts|js)$/, 'cli.$1');

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, command, '--profile', profile], {
      cwd: project, windowsHide: true, stdio: ['inherit', command === 'watch' ? 'inherit' : 'pipe', 'inherit'],
    });
    let result = '';

    child.stdout?.setEncoding('utf8').on('data', (chunk) => { result += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) { resolve(result); } else { reject(new Error('Builder failed for ' + profile + ' with exit code ' + code)); }
    });
  });
}

export async function buildFixtures(profile: string): Promise<{ outputPaths: Record<string, string> }> {
  const { packOutputs } = JSON.parse(await run('build', profile));

  return { outputPaths: packOutputs };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, profile = 'default'] = process.argv.slice(2);

  if (command === 'build') {
    await buildFixtures(profile);
  } else if (command === 'watch') {
    await run('watch', profile);
  } else {
    throw new Error('Usage: node scripts/test-fixtures.ts <build|watch> [profile]');
  }
}
