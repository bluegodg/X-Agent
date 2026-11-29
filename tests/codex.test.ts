import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexHarness, codexArguments } from '../src/adapters/harness/codex.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    const base = await realpath(tmpdir());
    const target = await realpath(directory);
    const rel = relative(base, target);
    if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !rel.startsWith('x-agent-codex-test-'))
      throw new Error('Unexpected test directory');
    await rm(target, { recursive: true, force: true });
  }
});

async function fixture(mode: 'normal' | 'fail' | 'wait' = 'normal') {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-codex-test-'));
  directories.push(directory);
  const entrypoint = join(directory, 'fixture.mjs');
  await writeFile(
    entrypoint,
    `
import {writeFile} from 'node:fs/promises';
let input=''; for await(const part of process.stdin) input+=part;
await writeFile('invocation.json',JSON.stringify({args:process.argv.slice(2),input,envKeys:Object.keys(process.env)}));
${
  mode === 'fail'
    ? "console.error('Native sandbox is unavailable'); process.exit(2);"
    : `
console.log(JSON.stringify({type:'thread.started',thread_id:'12345678-1234-1234-1234-123456789012'}));
console.log(JSON.stringify({type:'turn.started'}));
${
  mode === 'wait'
    ? 'setInterval(()=>{},1000);'
    : `
await writeFile('native-result.md','Fixture artifact');
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'CODEX_FIXTURE_DONE'}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:20,output_tokens:5,cached_input_tokens:0}}));
`
}
`
}
`,
    'utf8',
  );
  const adapter = new CodexHarness({
    dataDir: directory,
    enabled: true,
    isolationVerified: true,
    binary: process.execPath,
    prefixArgs: [entrypoint],
  });
  const cwd = await adapter.workspaceForTask('task-1');
  return { directory, adapter, cwd };
}

describe('Codex CLI adapter boundaries (fixture process, not real native sandbox evidence)', () => {
  it('fails closed before launch when isolation has not been verified', async () => {
    const adapter = new CodexHarness({ dataDir: '.', enabled: true });
    await expect(adapter.start({ taskId: 'a', assignmentId: 'b', prompt: 'test', cwd: '.' })).rejects.toThrow(
      'disabled',
    );
    expect(adapter.capabilities.available).toBe(false);
    expect(adapter.capabilities.customTools).toBe(false);
  });

  it('uses an explicit read-restricting profile without legacy sandbox overrides or bypass flags', () => {
    const args = codexArguments({ dataDir: '.' });
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('--strict-config');
    expect(args).toContain('default_permissions="x-agent-task"');
    expect(args.some((value) => value.includes('\":root\"=\"deny\"'))).toBe(true);
    expect(
      args.some((value) => value.includes('danger-full-access') || value.startsWith('--dangerously')),
    ).toBe(false);
    expect(args).not.toContain('--sandbox');
  });

  it('maps native JSONL identity, completion and text, and rejects live input', async () => {
    const { adapter, cwd } = await fixture();
    const handle = await adapter.start({
      taskId: 'task-1',
      assignmentId: 'run-1',
      prompt: 'Approved task material',
      cwd,
    });
    try {
      const report = await handle.completion;
      expect(report).toMatchObject({
        status: 'completed',
        sessionRef: 'codex:12345678-1234-1234-1234-123456789012',
        text: 'CODEX_FIXTURE_DONE',
      });
      expect(await readFile(join(cwd, 'native-result.md'), 'utf8')).toBe('Fixture artifact');
      const invocation = JSON.parse(await readFile(join(cwd, 'invocation.json'), 'utf8')) as {
        envKeys: string[];
      };
      expect(invocation.envKeys).not.toContain('DEEPSEEK_API_KEY');
      expect(invocation.envKeys).not.toContain('X_AGENT_TOKEN');
      await expect(handle.addInput('follow up')).rejects.toThrow('next Assignment');
      const resumed = await adapter.start({
        taskId: 'task-1',
        assignmentId: 'run-2',
        prompt: 'Continue',
        cwd,
        sessionRef: report.sessionRef,
      });
      await resumed.completion;
      resumed.dispose();
      const resumedInvocation = JSON.parse(await readFile(join(cwd, 'invocation.json'), 'utf8')) as {
        args: string[];
      };
      expect(resumedInvocation.args).toContain('resume');
    } finally {
      handle.dispose();
    }
  });

  it('requires a task-specific staged cwd and a matching persisted session binding', async () => {
    const { adapter, directory, cwd } = await fixture();
    await expect(
      adapter.start({ taskId: 'task-1', assignmentId: 'run-1', prompt: 'test', cwd: directory }),
    ).rejects.toThrow('dedicated task workspace');
    const other = await adapter.workspaceForTask('task-2');
    const first = await adapter.start({ taskId: 'task-1', assignmentId: 'run-1', prompt: 'test', cwd });
    const report = await first.completion;
    first.dispose();
    await expect(
      adapter.start({
        taskId: 'task-2',
        assignmentId: 'run-2',
        prompt: 'test',
        cwd: other,
        sessionRef: report.sessionRef,
      }),
    ).rejects.toThrow();
  });

  it('surfaces a native launch/sandbox failure rather than claiming completion', async () => {
    const { adapter, cwd } = await fixture('fail');
    await expect(
      adapter.start({ taskId: 'task-1', assignmentId: 'run-1', prompt: 'test', cwd }),
    ).rejects.toThrow('sandbox is unavailable');
  });

  it('waits for the spawned process to exit before reporting a requested stop', async () => {
    const { adapter, cwd } = await fixture('wait');
    const handle = await adapter.start({ taskId: 'task-1', assignmentId: 'run-1', prompt: 'wait', cwd });
    await handle.stop();
    expect((await handle.completion).status).toBe('stopped');
    handle.dispose();
  });
});
