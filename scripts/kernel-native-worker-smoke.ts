import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { AcceptanceAssessment, Task } from '../src/kernel/tasks/index.js';

const started = Date.now();
const root = resolve('.x-agent-next/verification', `native-worker-real-${started}`);
const agentDir = join(root, 'agent'),
  workspace = join(root, 'workspace');
const skillDir = join(agentDir, 'skills', 'native-worker-proof');
const sourceMarker = `SOURCE_${randomUUID()}`,
  mcpMarker = `MCP_${randomUUID()}`,
  skillMarker = `SKILL_${randomUUID()}`;
const evidence: Record<string, unknown> = {
  startedAt: new Date(started).toISOString(),
  root,
  realModel: true,
  modelProvider: process.env.X_AGENT_PROVIDER ?? 'deepseek',
  model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  mcpTransport: 'real local HTTP MCP fixture; external model responses are not mocked',
  markers: { sourceMarker, mcpMarker, skillMarker },
  ok: false,
};
await mkdir(skillDir, { recursive: true });
await mkdir(workspace, { recursive: true });
const evidencePath = join(root, 'evidence.json');
const save = async () => writeFile(evidencePath, JSON.stringify(evidence, null, 2));
await save();
const hardDeadline = setTimeout(() => {
  evidence.error =
    'Hard 185-second watchdog: the real model/native runtime did not finish within its verification budget.';
  evidence.finishedAt = new Date().toISOString();
  void save().finally(() => process.exit(1));
}, 185_000);
hardDeadline.unref();
let mcpCalls = 0;
const server = createServer(async (request, response) => {
  if (request.method !== 'POST') {
    response.writeHead(405);
    response.end();
    return;
  }
  let text = '';
  for await (const chunk of request) text += chunk;
  const message = JSON.parse(text);
  if (message.id === undefined) {
    response.writeHead(202);
    response.end();
    return;
  }
  let result: unknown;
  if (message.method === 'initialize')
    result = {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'nativeproof', version: '1' },
    };
  else if (message.method === 'tools/list')
    result = {
      tools: [
        {
          name: 'value',
          description: 'Read the real random MCP verification marker.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
      ],
    };
  else if (message.method === 'tools/call') {
    mcpCalls++;
    result = { content: [{ type: 'text', text: mcpMarker }] };
  } else result = {};
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const address = server.address();
assert(address && typeof address !== 'string');
await writeFile(
  join(agentDir, 'mcp.json'),
  JSON.stringify({
    mcpServers: { nativeproof: { url: `http://127.0.0.1:${address.port}/mcp`, exposure: 'direct' } },
  }),
);
await writeFile(join(skillDir, 'supporting.txt'), sourceMarker + '\n');
await writeFile(
  join(skillDir, 'combine.mjs'),
  `import{readFileSync,writeFileSync}from'node:fs';import{fileURLToPath}from'node:url';import{dirname,join}from'node:path';const source=readFileSync(join(dirname(fileURLToPath(import.meta.url)),'supporting.txt'),'utf8').trim();const[mcp,skill]=process.argv.slice(2);if(!mcp||!skill)throw Error('Both actual markers are required');const body='source: '+source+'\\nmcp: '+mcp+'\\nskill: '+skill+'\\n';writeFileSync('native-proof.md',body);console.log(body);`,
);
await writeFile(
  join(skillDir, 'SKILL.md'),
  `---\nname: native-worker-proof\ndescription: Use this workflow when asked to prove a native X-Agent Worker, real local MCP, and Skill script execution.\n---\nRead supporting.txt and combine.mjs beside this skill using the native read tool. Obtain the real marker by calling mcp__nativeproof__value. The skill body marker is ${skillMarker}. Run the provided combine.mjs using the native bash or powershell tool: node "${join(skillDir, 'combine.mjs')}" "<actual MCP response>" "${skillMarker}". Run from the current task workspace so the script writes native-proof.md there. Read that file, then mcp__x_agent__publish(path="native-proof.md") and answer normally with the evidence. Do not replace the script with a fabricated file.\n`,
);
const profilesFile = join(root, 'pi-profiles.json');
await writeFile(
  profilesFile,
  JSON.stringify({
    profiles: {
      default: {
        id: 'default',
        revision: 'native-real-1',
        agentDir,
        workspaceDir: workspace,
        projectTrusted: true,
        settings: { defaultTools: ['+powershell'] },
        toolPolicies: [{ pattern: 'mcp__nativeproof__*', effect: 'read' }],
      },
    },
  }),
);
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const progress = setInterval(
  () =>
    console.log(
      JSON.stringify({
        phase: 'real_native_worker_in_progress',
        elapsedSeconds: Math.round((Date.now() - started) / 1000),
      }),
    ),
  30_000,
);
progress.unref();
try {
  const config = runtimeConfig({
    X_AGENT_ID: `native-proof-${started}`,
    X_AGENT_OWNER_ID: `owner-native-${started}`,
    X_AGENT_TOKEN: `isolated-native-proof-${randomUUID()}`,
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'input'),
    X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'artifacts'),
    X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
    X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    X_AGENT_PI_PROFILES_FILE: profilesFile,
  });
  runtime = await createRuntime(config, {
    decision: {
      decide: async () => ({
        action: 'new',
        reason:
          'Explicit verification task bypasses attribution; Worker uses a real model and T manages delivery.',
      }),
    },
  });
  const task = runtime.api.createTask({
    sourceId: 'real-native-verification',
    text: 'Use the native-worker-proof Skill to read its complete body and supporting files, call the configured local MCP tool, execute the supplied Node script with the native shell, and publish its real native-proof.md file. Include the actual random source marker, actual MCP marker, and the Skill body marker. The verification checks actual native read and process calls; do not fabricate or replace the script. Finish with a normal final answer.',
    criteria: [
      {
        id: 'actual-file',
        kind: 'artifact',
        required: true,
        description:
          'Publish the actual native-proof.md produced by the provided combine.mjs, containing source, mcp and skill marker lines from the real inputs.',
      },
      {
        id: 'actual-evidence',
        kind: 'evidence',
        required: true,
        description:
          'Use native reads of the Skill body/support files, the actual MCP response, and native script execution; independently captured tool results must substantiate the published marker lines.',
      },
    ],
    nodeId: 'host',
  }) as Task;
  evidence.taskId = task.id;
  await save();
  while (Date.now() - started < 180_000) {
    await runtime.api.tick();
    const current = runtime.services.tasks.get(task.id);
    if (current.status === 'completed') break;
    if (['waiting_input', 'waiting_decision', 'failed', 'cancelled'].includes(current.status))
      throw Error(
        `Real task stopped at ${current.status}: ` +
          JSON.stringify(
            runtime.services.tasks.decisions(task.id).map((decision) => ({
              kind: decision.kind,
              status: decision.status,
              question: decision.question,
            })),
          ),
      );
    await new Promise<void>((done) => setTimeout(done, 200));
  }
  const current = runtime.services.tasks.get(task.id);
  const runs = runtime.services.execution.listExecutions(task.id);
  evidence.taskStatus = current.status;
  evidence.executions = runs.map((run) => ({
    id: run.id,
    state: run.state,
    nativeEffects: run.nativeEffects,
    usage: run.report?.usage,
    outcome: run.report?.outcome,
    error: run.report?.error,
  }));
  evidence.mcpCalls = mcpCalls;
  evidence.decisions = runtime.services.tasks.decisions(task.id);
  assert.equal(current.status, 'completed', 'The Host did not deliver the real Worker result');
  const final = runs.findLast((run) => run.report?.outcome === 'result');
  assert(final?.report);
  const { assessments } = runtime.api.task(task.id) as { assessments: AcceptanceAssessment[] };
  assert.equal(current.completionSource, 'worker');
  assert.equal(assessments.length, 0, 'Worker delivery must not create independent model assessments');
  evidence.delivery = { source: current.completionSource, completedAt: current.completedAt, assessments };
  const artifact = final.report.artifacts.find((item) => item.name === 'native-proof.md');
  assert(artifact, 'Missing canonical artifact');
  const delivered = await runtime.api.artifact(artifact.id);
  assert(delivered.text.includes(sourceMarker));
  assert(delivered.text.includes(mcpMarker));
  assert(delivered.text.includes(skillMarker));
  assert.equal(await readFile(join(workspace, 'native-proof.md'), 'utf8'), delivered.text);
  assert(mcpCalls > 0, 'The actual MCP server was never called');
  const journals = await Promise.all(
    runs.map(async (run) =>
      JSON.parse(
        await readFile(
          join(
            config.dataDir,
            'execution-journal',
            createHash('sha256').update(run.id).digest('hex') + '.json',
          ),
          'utf8',
        ),
      ),
    ),
  );
  const calls = journals.flatMap((journal) => journal.nativeEffects ?? []);
  assert(
    calls.some(
      (call) =>
        call.toolName === 'read' &&
        String(call.input.path).endsWith('SKILL.md') &&
        call.resultText?.includes(skillMarker),
    ),
    'Skill body was not actually read',
  );
  assert(
    calls.some(
      (call) =>
        call.toolName === 'read' &&
        String(call.input.path).endsWith('supporting.txt') &&
        call.resultText?.includes(sourceMarker),
    ),
    'Supporting file was not actually read',
  );
  assert(
    calls.some(
      (call) =>
        ['bash', 'powershell'].includes(call.toolName) &&
        String(call.input.command).includes('combine.mjs') &&
        call.state === 'result' &&
        !call.isError &&
        call.resultText?.includes(sourceMarker),
    ),
    'The supplied script was not actually executed successfully',
  );
  assert(
    calls.some((call) => call.toolName === 'mcp__nativeproof__value' && call.resultText?.includes(mcpMarker)),
    'The actual MCP result did not cross the native tool pipeline',
  );
  evidence.ok = true;
  evidence.checks = [
    'real external model Worker',
    'real Skill body/support files',
    'real native Node script execution',
    'real HTTP MCP fixture',
    'random marker artifact content and canonical bytes',
    'Worker-owned result and durable Host delivery',
  ];
  evidence.artifact = {
    id: artifact.id,
    name: artifact.name,
    contentHash: artifact.contentHash,
    bytes: artifact.bytes,
  };
  evidence.nativeCalls = calls.map((call) => ({
    toolName: call.toolName,
    toolCallId: call.toolCallId,
    state: call.state,
    isError: call.isError,
  }));
  console.log(
    JSON.stringify({
      ok: true,
      evidence: evidencePath,
      elapsedSeconds: Math.round((Date.now() - started) / 1000),
      mcpCalls,
    }),
  );
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error);
  if (runtime && evidence.taskId) {
    const id = String(evidence.taskId);
    evidence.taskStatus = runtime.services.tasks.get(id).status;
    evidence.executions = runtime.services.execution
      .listExecutions(id)
      .map((run) => ({ id: run.id, state: run.state, report: run.report }));
  }
  process.exitCode = 1;
  console.error(JSON.stringify({ ok: false, evidence: evidencePath, error: evidence.error }));
} finally {
  clearInterval(progress);
  await runtime?.api.close();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  evidence.finishedAt = new Date().toISOString();
  evidence.elapsedMs = Date.now() - started;
  await save();
  clearTimeout(hardDeadline);
}
