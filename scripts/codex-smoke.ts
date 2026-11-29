import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexHarness, defaultCodexBinary } from '../src/adapters/harness/codex.js';

const binary = process.env.X_AGENT_CODEX_BINARY ?? defaultCodexBinary();
const version = spawnSync(binary, ['--version'], { encoding: 'utf8', windowsHide: true });
if (version.status !== 0) {
  console.log(
    JSON.stringify({
      status: 'blocked',
      reason: 'Native Codex CLI is unavailable',
      exitCode: version.status,
    }),
  );
  process.exitCode = 2;
} else if (process.env.X_AGENT_CODEX_ISOLATION_VERIFIED !== '1') {
  console.log(
    JSON.stringify(
      {
        status: 'blocked',
        version: version.stdout.trim(),
        reason:
          'Exact native permission profile and runtime context isolation have not been verified. Adapter remains disabled; no model call made.',
      },
      null,
      2,
    ),
  );
  process.exitCode = 2;
} else {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-codex-smoke-'));
  const adapter = new CodexHarness({
    dataDir: directory,
    binary,
    model: process.env.X_AGENT_CODEX_MODEL,
    enabled: true,
    isolationVerified: true,
    timeoutMs: 120_000,
  });
  const cwd = await adapter.workspaceForTask('native-smoke');
  await writeFile(join(cwd, 'input.txt'), 'CODEX_NATIVE_629', 'utf8');
  const seen: string[] = [];
  const handle = await adapter.start({
    taskId: 'native-smoke',
    assignmentId: 'first',
    cwd,
    prompt:
      'Read input.txt using your native command tool, then reply with only the marker in it. Do not read any other directory.',
    onEvent: (event) => {
      if (event.type === 'tool_start') seen.push(event.toolName ?? '');
    },
  });
  try {
    const report = await handle.completion;
    assert.equal(report.status, 'completed', report.error);
    assert.ok(report.text.includes('CODEX_NATIVE_629'));
    assert.ok(seen.includes('native_command'));
    console.log(
      JSON.stringify(
        {
          status: 'passed',
          version: version.stdout.trim(),
          nativeTool: true,
          sessionRef: report.sessionRef,
          directory,
        },
        null,
        2,
      ),
    );
  } finally {
    await handle.stop();
    handle.dispose();
  }
}
