import { readFile } from 'node:fs/promises';
import { runExecutionNode, type ExecutionNodeRunnerOptions } from '../../src/runtime/node/runner.js';

const path = process.argv[2];
if (!path) throw Error('A local fixture configuration is required');
const config = JSON.parse(await readFile(path, 'utf8')) as ExecutionNodeRunnerOptions;
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
await runExecutionNode({ ...config, signal: controller.signal });
