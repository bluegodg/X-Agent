import { readFile } from 'node:fs/promises';
import { runExecutionNode, type ExecutionNodeRunnerOptions } from '../../src/runtime/node/runner.js';

// Independent process, with exactly the same public NodeRunner used by deployment.
// Its JSON contains deployment-local profiles, never executable callbacks.
const options = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as ExecutionNodeRunnerOptions;
const lifetime = new AbortController();
const errors = new Set<string>();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => lifetime.abort());

await runExecutionNode({
  ...options,
  signal: lifetime.signal,
  http: async (input, init) => {
    const response = await fetch(input, init);
    if (!response.ok) {
      const detail = `DSH_NODE_WIRE ${String(input).split('/').at(-1)} ${response.status} ${(await response.clone().text()).slice(0, 2000)}`;
      if (!errors.has(detail)) {
        errors.add(detail);
        process.stderr.write(detail + '\n');
      }
    }
    return response;
  },
});
