import fs from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { planI18n } from './compile.ts';
import { evaluateResources } from './source.ts';
import type { I18nOptions, I18nResult } from './types.ts';

/** Compile trusted translation modules using the Builder's module evaluator. */
export async function compileI18n(options: I18nOptions): Promise<I18nResult> {
  const root = resolve(options.root);
  const dependencyRoot = resolve(root, options.dependencyRoot ?? '.');
  const { createModuleEvaluator, javascript, parseJson } = await import('@bedrock-core/builder/compiler');
  const evaluateModule = createModuleEvaluator(root, dependencyRoot);
  const settings = { aliases: options.aliases, tsconfig: options.tsconfig && resolve(root, options.tsconfig) };
  const { result, pending } = await planI18n({ ...options, root, dependencyRoot }, (files, entry) =>
    evaluateResources(files, entry, (evaluation) => {
      const absolutePath = entry?.file ?? files[0];

      return evaluateModule({ path: relative(root, absolutePath), absolutePath }, evaluation);
    }, settings), { javascript, parseJson });

  // Keep the previous outputs if writing any file fails or the caller cancels.
  const written: { file: string; previous?: Buffer }[] = [];

  try {
    for (const [file, content] of pending) {
      options.signal?.throwIfAborted();
      const previous = await fs.readFile(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') { throw error; }

        return undefined;
      });

      if (previous?.toString('utf8') === content) { continue; }

      await fs.mkdir(dirname(file), { recursive: true });
      const handle = await fs.open(file, previous === undefined ? 'wx' : 'w');

      written.push({ file, previous });

      try {
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    for (const { file, previous } of written.reverse()) {
      if (previous === undefined) { await fs.rm(file, { force: true }); } else { await fs.writeFile(file, previous); }
    }

    throw error;
  }

  return result;
}
