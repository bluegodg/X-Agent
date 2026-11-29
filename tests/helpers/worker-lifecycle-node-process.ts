import { readFile } from 'node:fs/promises';
import { runExecutionNode, type ExecutionNodeRunnerOptions } from '../../src/runtime/node/runner.js';
const config = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as ExecutionNodeRunnerOptions;
const controller = new AbortController();
const seenErrors = new Set<string>();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
await runExecutionNode({
  ...config,
  signal: controller.signal,
  http: async (input, init) => {
    const result = await fetch(input, init);
    if (!result.ok) {
      const error =
        'NODE_WIRE ' +
        String(input).split('/').at(-1) +
        ' ' +
        result.status +
        ' ' +
        (await result.clone().text()).slice(0, 2000) +
        '\n';
      if (!seenErrors.has(error)) {
        seenErrors.add(error);
        process.stderr.write(error);
      }
    }
    return result;
  },
});
