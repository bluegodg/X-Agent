import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CodexAppHarness, resolveCodexAppBinary } from '../src/adapters/harness/codex-app.js';

// Uses Codex's configured provider. Only the verification task and its public receipts are recorded here.
const directory = resolve('.x-agent-next/verification');
await mkdir(directory, { recursive: true });
const root = await mkdtemp(join(directory, 'codex-provider-'));
const cwd = join(root, 'work');
await mkdir(cwd);
const binary = await resolveCodexAppBinary(process.env.X_AGENT_CODEX_BINARY);
const driver = new CodexAppHarness({ binary, dataDir: root });
const receipts: string[] = [];
const events: string[] = [];
const reports: unknown[] = [];
let result: Record<string, unknown>;
try {
  const handle = await driver.start({
    taskId: 'codex-verification-task',
    assignmentId: 'codex-verification-assignment',
    cwd,
    systemPrompt:
      'You are a Worker. Submit the final answer by calling the X-Agent report tool with state ready and text.',
    prompt: '',
    initialInputs: [{ id: 'native-input', text: 'Write one short welcome to a book club.' }],
    settings: {
      ...(process.env.X_AGENT_TEST_MODEL ? { model: process.env.X_AGENT_TEST_MODEL } : {}),
      effort: 'low',
    },
    tools: [
      {
        name: 'report',
        description: 'Submit the answer using state ready and text.',
        schema: {
          type: 'object',
          properties: { state: { type: 'string', enum: ['ready'] }, text: { type: 'string' } },
          required: ['state', 'text'],
        },
        execute: async ({ state, text }) => {
          reports.push({ state, text });
          return { recorded: true };
        },
      },
    ],
    onInputReceipt: (receipt) => {
      receipts.push(receipt.stage);
    },
    onEvent: (event) => {
      events.push(event.type);
    },
  });
  const timer = setTimeout(() => void handle.stop(), 90_000);
  try {
    const outcome = await handle.completion;
    result = {
      status: outcome.status,
      hasAnswer: Boolean(outcome.text.trim()),
      reports,
      receipts,
      events,
      diagnostic: outcome.error,
    };
  } finally {
    clearTimeout(timer);
    await handle.dispose?.();
  }
} catch (error) {
  result = {
    status: 'failed',
    diagnostic: error instanceof Error ? error.message : 'native provider failed',
  };
}
if (typeof result.diagnostic === 'string')
  result.diagnostic = result.diagnostic
    .replace(/https?:\/\/[^\s]+/g, '[endpoint]')
    .replace(/Bearer\s+[^\s]+|(?:sk|rk)-[\w-]+/gi, '[redacted]')
    .slice(0, 350);
await writeFile(join(root, 'provider-result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ directory: root, ...result }));
if (result.status !== 'completed' || !reports.length || !receipts.includes('read')) process.exitCode = 1;
