import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkerStart, WorkerReport, NativeInputReceipt } from '../../src/adapters/harness/types.js';
import type { AssignmentExecutionSpec } from '../../src/kernel/execution/contracts.js';
import { mergeWorkspaceObservation } from '../../src/kernel/execution/workspace.js';
import { NativeWorkerGateway } from '../../src/runtime/adapters/execution/native-worker-gateway.js';
import type { RuntimeApi } from '../../src/runtime/api-contract.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { packNodeEvents } from '../../src/runtime/node/batches.js';
import type {
  NativeWorkController,
  NativeWorkContext,
} from '../../src/runtime/adapters/execution/native-worker-port.js';

const cleanup: Array<() => Promise<void>> = [];
const recoveryArtifactText = '会议 "通知"\n第一行\nSecond line with \\ and "quotes".\n';
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(
  options: {
    native?: boolean;
    allowed?: boolean;
    managed?: boolean;
    awaitingWork?: boolean;
    afterNativeFailures?: number;
    remoteTools?: boolean;
    recoveryArtifact?: 'available' | 'unavailable';
    controlledStop?: boolean;
    stopWorkKnown?: boolean;
    workspaceDir?: string | true;
    selectedWorkspace?: string;
    taskId?: string;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-reply-boundary-'));
  cleanup.push(async () => {
    const target = await realpath(root),
      scope = relative(await realpath(tmpdir()), target);
    if (isAbsolute(scope) || scope.startsWith('..') || !scope.startsWith('x-agent-reply-boundary-'))
      throw Error('Unsafe fixture cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  let input!: WorkerStart, finish!: (r: WorkerReport) => void;
  const receipts: NativeInputReceipt[] = [];
  let nativeReports = 0;
  let recoveryReadAttempts = 0;
  let enterStop!: () => void, failDuringStop!: () => void, closeStop!: () => void;
  const stopEntered = new Promise<void>((done) => {
      enterStop = done;
    }),
    stopFailure = new Promise<void>((done) => {
      failDuringStop = done;
    }),
    stopClosed = new Promise<void>((done) => {
      closeStop = done;
    });
  let workContext!: NativeWorkContext;
  const work: NativeWorkController = {
    register: (value) => {
      workContext = value;
    },
    tools: () =>
      ['run_job', 'spawn_subagent', 'read_work', 'send_subagent_input', 'stop_work'].map((name) => ({
        name,
        description: name,
        schema: {},
        execute: async () => null,
      })),
    observations: async () => [],
    noteInput: async () => {},
    whenIdle: async () => false,
    awaitingResult: async () => options.awaitingWork ?? false,
    unsettled: async () => false,
    stopAssignment: async () => options.stopWorkKnown ?? true,
    control: async () => {
      throw Error('No work');
    },
    close: async () => {},
  };
  const makeGateway = () =>
    new NativeWorkerGateway({
      harness: 'pi',
      nodeId: 'host',
      dataDir: root,
      artifactRoot: join(root, 'artifacts'),
      resources: { input: root },
      resolveWorkspaceRoot: async (selection) => {
        if (selection.rootPath !== options.selectedWorkspace) throw new Error('Workspace grant missing');
        return realpath(selection.rootPath!);
      },
      modelProfiles: { default: {} },
      agentProfiles: {
        default: {
          workspaceDir: options.workspaceDir === true ? join(root, 'shared') : options.workspaceDir,
          managedWork:
            options.managed === undefined ? undefined : { jobs: options.managed, subagents: options.managed },
        },
      },
      work,
      bridge: {
        checkActive: async () => true,
        beforeNativeTool: async () => {},
        afterNativeTool: async () => {
          if (++nativeReports <= (options.afterNativeFailures ?? 0))
            throw Error('Host report connection failed');
        },
        requestMemory: async () => [],
        proposeLearning: async () => ({ id: 'candidate', state: 'pending' }),
        delegate: async () => ({ id: 'dependency', state: 'pending' }),
        readArtifact: async () => {
          if (options.recoveryArtifact === 'unavailable' && recoveryReadAttempts++ === 0)
            throw Error('Artifact temporarily unavailable during staging');
          if (options.recoveryArtifact)
            return { id: 'prior-artifact', name: 'notice.md', text: recoveryArtifactText };
          throw Error('Unused');
        },
      },
      runtimeFactory: () => ({
        start: async (value) => {
          input = value;
          const completion = new Promise<WorkerReport>((resolve) => {
            finish = resolve;
          });
          return {
            sessionRef: 'native-session',
            completion,
            inputReceipts: () => receipts,
            addInput: async () => ({ delivery: 'queued' as const }),
            stop: async () => {
              enterStop();
              if (options.controlledStop) {
                await stopFailure;
                finish({
                  status: 'failed',
                  text: '',
                  error: 'Execution stopped at a stale context boundary',
                  sessionRef: 'native-session',
                });
                await stopClosed;
              } else finish({ status: 'stopped', text: '', sessionRef: 'native-session' });
            },
            dispose: () => {},
          };
        },
      }),
    });
  const gateway = makeGateway();
  cleanup.push(() => gateway.close());
  cleanup.push(async () => {
    failDuringStop();
    closeStop();
  });
  const allowed = options.allowed ?? true;
  const assignmentId = randomUUID();
  const spec: AssignmentExecutionSpec = {
    ...(options.selectedWorkspace && { workspace: {
      id: 'registered-project', nodeId: 'host', rootPath: options.selectedWorkspace,
      kind: 'registered', access: 'write', reason: '主人指明项目',
    } as const }),
    taskId: options.taskId ?? 'task',
    workerId: 'worker',
    assignmentId,
    epoch: 1,
    placement: { harness: 'pi', nodeId: 'host', ...(options.remoteTools ? { toolNodeId: 'edge' } : {}) },
    modelProfileId: 'default',
    criteria: [],
    inputs: [
      { id: 'm1', text: 'Write a Chinese notice.' },
      { id: 'm2', text: 'Write an English version.' },
      { id: 'ref', role: 'reference', text: 'Background only.' },
    ],
    memory: [],
    authorization: {
      readResources: allowed ? ['input'] : [],
      writeResources: allowed ? ['artifacts'] : [],
      httpOrigins: allowed ? ['https://example.test'] : [],
      allowMemory: allowed,
      allowLearning: allowed,
      allowDelegation: allowed,
      externalPeers: allowed ? ['peer'] : [],
      ...(options.native === false
        ? {}
        : { nativeAgent: { profileId: 'default', trust: 'trusted-native' as const } }),
    },
  };
  if (options.recoveryArtifact)
    spec.recovery = {
      criteria: [],
      confirmedProgress: [],
      inputs: [],
      artifacts: [
        {
          id: 'prior-artifact',
          taskId: spec.taskId,
          assignmentId: 'prior-run',
          name: 'notice.md',
          mediaType: 'text/plain',
          contentHash: createHash('sha256').update(recoveryArtifactText).digest('hex'),
          bytes: Buffer.byteLength(recoveryArtifactText),
        },
      ],
      unresolvedIssues: [],
      collaborations: [],
      memory: [],
      authorization: spec.authorization,
    };
  await gateway.start(spec);
  const tool = (name: string) => input.tools!.find((t) => t.name === name)!;
  const read = async (id: string) => {
    const r: NativeInputReceipt = {
      id: `${id}:read`,
      inputId: id,
      taskId: spec.taskId,
      assignmentId: spec.assignmentId,
      sessionRef: 'native-session',
      nativeMessageId: id,
      nativeEntryId: id,
      stage: 'read',
      at: new Date().toISOString(),
    };
    receipts.push(r);
    await input.onInputReceipt?.(r);
  };
  const reply = (id: string, text: string) => input.onEvent?.({ type: 'reply', nativeMessageId: id, text });
  const observe = () => gateway.observe(spec.assignmentId, spec.placement);
  const done = async (text: string) => {
    finish({ status: 'completed', text, sessionRef: 'native-session' });
    for (let i = 0; i < 100; i++) {
      const o = await observe();
      if (o.report) return o;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw Error('Assignment did not settle');
  };
  return {
    input,
    spec,
    journalDirectory: join(root, 'execution-journal'),
    reopenJournal: async () => {
      const reopened = makeGateway();
      cleanup.push(() => reopened.close());
      return reopened.observe(spec.assignmentId, spec.placement);
    },
    tool,
    read,
    reply,
    observe,
    done,
    nativeReports: () => nativeReports,
    requestStop: () => gateway.requestStop(spec.assignmentId, spec.placement),
    stopEntered,
    failDuringStop,
    closeStop,
    capabilities: () => gateway.capabilities(spec.placement),
    workChanged: () => workContext.changed(),
  };
}

describe('native reply boundaries and lean management', () => {
  it('delivers one ready with 101 collected output files through the Host event route', async () => {
    const f = await fixture();
    const names = Array.from({ length: 101 }, (_, index) => `piece-${index}.txt`);
    await Promise.all(names.map(name => writeFile(join(f.input.cwd!, 'outputs', name), name)));
    await f.read('m1');
    expect(await f.tool('report').execute({ state: 'ready', text: 'The files are attached.' })).toEqual({ recorded: true });
    const observation = await f.done('');
    const { observations, receipts } = packNodeEvents([observation], [], () => f.spec);
    const received: string[][] = [];
    const api = {
      authenticateNode: () => true,
      nodeEvents: (_id: string, data: { observations: typeof observations }) => {
        for (const item of data.observations)
          for (const event of item.events)
            if (event.type === 'reply') received.push(event.report!.artifacts.map(artifact => artifact.name));
        return { ok: true };
      },
    };
    const http = createRuntimeHttp(api as unknown as RuntimeApi, 'isolated-report-test-token');
    try {
      const response = await http.inject({ method: 'POST', url: '/v1/nodes/edge/events',
        headers: { authorization: 'Bearer node-token' }, payload: { observations, receipts } });
      expect(response.statusCode, response.body).toBe(200);
      expect(received.map(items => items.sort())).toEqual([names.map(name => 'outputs/' + name).sort()]);
    } finally { await http.close(); }
  });
  it('retains only witnessed file writes for each task using the same registered workspace', async () => {
    const initial = await fixture();
    const project = await realpath(initial.input.cwd!);
    const first = await fixture({ selectedWorkspace: project, taskId: 'meeting' });
    const second = await fixture({ selectedWorkspace: project, taskId: 'budget' });
    expect(first.input.cwd).toBe(project);
    expect(second.input.cwd).toBe(project);
    await writeFile(join(project, 'pre-existing.md'), 'not attributed to either task');
    for (const [worker, filename] of [[first, 'agenda.md'], [second, 'finance.md']] as const) {
      const call = { toolName: 'write', toolCallId: randomUUID(), input: { path: filename, content: filename } };
      await worker.input.beforeToolCall!(call);
      await writeFile(join(project, filename), filename);
      await worker.input.afterToolCall!({ ...call, content: [], isError: false });
      const errorCall = { ...call, toolCallId: randomUUID(), input: { ...call.input, path: 'pre-existing.md' } };
      await worker.input.beforeToolCall!(errorCall);
      await worker.input.afterToolCall!({ ...errorCall, content: [], isError: true });
      const observed = await worker.done('Draft left in workspace');
      expect(observed.workspace).toMatchObject({ id: 'registered-project', nodeId: 'host', rootPath: project });
      expect(observed.workspaceFiles).toEqual([expect.objectContaining({ path: filename, toolCallId: call.toolCallId })]);
      expect(observed.report?.artifacts).toEqual([]);
      const reopened = await worker.reopenJournal();
      expect(reopened.workspaceFiles).toEqual(observed.workspaceFiles);
      expect(mergeWorkspaceObservation(worker.spec, observed, reopened).workspaceFiles).toEqual(observed.workspaceFiles);
      expect(() => mergeWorkspaceObservation(worker.spec, observed, {
        workspace: { ...observed.workspace!, id: 'another-workspace' },
      })).toThrow(/does not match/);
    }
  });
  it('attaches only attributable versions when two tasks use the same output directory', async () => {
    const first = await fixture({ workspaceDir: true, taskId: 'first-task' });
    const workspace = first.input.cwd!;
    const second = await fixture({ workspaceDir: workspace, taskId: 'second-task' });
    await first.read('m1');
    await second.read('m1');
    const save = (name: string, text: string) => writeFile(join(workspace, 'outputs', name), text);
    const startWrite = async (worker: typeof first, text: string) => {
      const call = { toolName: 'write', toolCallId: randomUUID(), input: { path: 'outputs/shared.md', content: text } };
      await worker.input.beforeToolCall!(call);
      await save('shared.md', text);
      return () => worker.input.afterToolCall!({ ...call, isError: false, content: [] });
    };
    const finishSecondWrite = await startWrite(second, 'Second task intended result');
    const finishFirstWrite = await startWrite(first, 'First task result');
    await finishFirstWrite();
    // The second write's completion event arrives after another task has replaced the same file.
    await finishSecondWrite();
    await save('other-script.pdf', 'Private script output');
    await save('explicit.md', 'Selected result');
    await second.tool('publish').execute({ path: 'outputs/explicit.md' });
    await first.tool('report').execute({ state: 'ready', text: 'First ready' });
    await second.tool('report').execute({ state: 'ready', text: 'Second ready' });
    expect((await first.done('')).report!.artifacts.map(item => [item.name, item.text])).toEqual([
      ['outputs/shared.md', 'First task result'],
    ]);
    expect((await second.done('')).report!.artifacts.map(item => [item.name, item.text])).toEqual([
      ['outputs/explicit.md', 'Selected result'],
    ]);
    const next = await fixture({ workspaceDir: workspace, taskId: 'later-task' });
    await next.read('m1');
    await next.tool('report').execute({ state: 'ready', text: 'A separate task with no file deliverables' });
    expect((await next.done('')).report!.artifacts).toEqual([]);
  });
  it.each([true, false])('replays a durable ready and its frozen file after restart (all work covered: %s)', async (allCovered) => {
    const f = await fixture();
    await f.read('m1');
    if (allCovered) await f.read('m2');
    await writeFile(join(f.input.cwd!, 'outputs', 'notice.md'), '中文通知。');
    await f
      .tool('report')
      .execute({ state: 'ready', text: '中文版本' }, undefined, { toolCallId: 'zh-ready' });
    const replay = await f.reopenJournal();
    expect(replay.state).toBe(allCovered ? 'result' : 'interrupted');
    expect(replay.report?.replyId).toBe(allCovered ? 'zh-ready' : undefined);
    expect(replay.events.filter((event) => event.type === 'reply').map((event) => event.report)).toEqual([
      expect.objectContaining({
        replyId: 'zh-ready',
        text: '中文版本',
        handledInputIds: allCovered ? ['m1', 'm2'] : ['m1'],
        artifacts: [expect.objectContaining({ text: '中文通知。' })],
      }),
    ]);
  });
  it('only acknowledges the explicit ready after a successful journal write', async () => {
    const f = await fixture();
    await f.read('m1');
    const submit = () =>
      f.tool('report').execute({ state: 'ready', text: '已写好。' }, undefined, { toolCallId: 'stable' });
    const directory = f.journalDirectory;
    await rename(directory, directory + '-temporarily-offline');
    try {
      await writeFile(directory, 'journal temporarily unavailable');
      await expect(submit()).rejects.toThrow();
      await expect(f.observe()).rejects.toThrow();
    } finally {
      await unlink(directory);
      await rename(directory + '-temporarily-offline', directory);
    }
    await expect(submit()).resolves.toMatchObject({ recorded: true });
    const observation = await f.done('');
    expect(observation.report?.replyId).toBe('stable');
    expect(observation.events.filter((event) => event.report?.replyId === 'stable')).toHaveLength(1);
  });
  it('waits for real native closure when a context boundary rejects during a requested stop', async () => {
    const f = await fixture({ controlledStop: true });
    const stopping = f.requestStop();
    await f.stopEntered;
    await expect(
      f.input.beforeToolCall!({
        toolCallId: 'cancelled-read',
        toolName: 'read',
        input: { path: 'source.txt' },
      }),
    ).rejects.toThrow('stopping');
    f.failDuringStop();
    await new Promise<void>((done) => setImmediate(done));
    expect((await f.observe()).report).toBeUndefined();
    f.closeStop();
    expect(await stopping).toMatchObject({ stage: 'confirmed', state: 'stopped' });
    expect((await f.observe()).report?.outcome).toBe('stopped');
  });
  it('does not relabel a genuine native failure as a stop just because stop was also requested', async () => {
    const f = await fixture({ controlledStop: true });
    const stopping = f.requestStop();
    await f.stopEntered;
    f.failDuringStop();
    await new Promise<void>((done) => setImmediate(done));
    expect((await f.observe()).report?.outcome).toBe('failed');
    f.closeStop();
    await stopping;
    expect((await f.observe()).report?.outcome).toBe('failed');
  });
  it('keeps stop unconfirmed when owned child work is still unknown', async () => {
    const f = await fixture({ stopWorkKnown: false });
    expect(await f.requestStop()).toMatchObject({ stage: 'accepted' });
  });
  it('does not turn a late fenced reply into a persistence failure during stop', async () => {
    const f = await fixture({ controlledStop: true });
    await f.read('m1');
    const stopping = f.requestStop();
    await f.stopEntered;
    await expect(f.input.beforeModelRequest!()).rejects.toThrow('stopping');
    await f.reply('late-answer', '迟到的答复');
    f.failDuringStop();
    f.closeStop();
    await stopping;
    const o = await f.observe();
    expect(o.report?.outcome).toBe('stopped');
    expect(o.events.filter((e) => e.type === 'reply')).toHaveLength(0);
  });
  it('advertises Pi jobs and subagents only when a configured profile enables them', async () => {
    const native = await fixture({ managed: false });
    expect(native.capabilities()).toMatchObject({ backgroundWork: false, subagents: false });
    const extended = await fixture({ managed: true });
    expect(extended.capabilities()).toMatchObject({ backgroundWork: true, subagents: true });
  });
  it('allows a ready retry once the required attached work actually finishes', async () => {
    const options = { awaitingWork: true };
    const f = await fixture(options);
    await f.read('m1');
    const report = f.tool('report');
    expect(await report.execute({ state: 'ready', text: '初稿' })).toMatchObject({ recorded: false });
    options.awaitingWork = false;
    await f.workChanged();
    expect(await report.execute({ state: 'ready', text: '完整结果' })).toMatchObject({ recorded: true });
    const observation = await f.done('');
    expect(observation.events.filter((event) => event.type === 'reply')).toHaveLength(1);
    expect(observation.report?.text).toBe('完整结果');
  });
  it('reveals an authorized local directory on demand and retains the remote file bridge', async () => {
    const local = await fixture();
    expect(local.input.startContext).not.toHaveProperty('localReadResources');
    const read = local.tool('get_resource');
    const { directory } = (await read.execute({ resource: 'files:inbox/' })) as { directory: string };
    await writeFile(join(directory, 'participants.txt'), '12 readers');
    expect(await read.execute({ resource: 'files:inbox/' })).toMatchObject({
      directory,
      entries: expect.arrayContaining([expect.objectContaining({ name: 'participants.txt', resource: 'files:inbox/participants.txt' })]),
    });
    expect(await readFile(join(directory, 'participants.txt'), 'utf8')).toBe('12 readers');
    await expect(read.execute({ resource: 'files:private/' })).rejects.toThrow();
    await expect(read.execute({ resource: 'files:inbox/../' })).rejects.toThrow();
    const remote = await fixture({ remoteTools: true });
    expect(remote.input.tools?.map((tool) => tool.name)).toContain('get_resource');
    expect(remote.input.startContext).not.toHaveProperty('localReadResources');
  });
  it('stages actual recovery bytes for native reading and keeps canonical access when staging is unavailable', async () => {
    const staged = await fixture({ recoveryArtifact: 'available' });
    const paths = staged.input.startContext!.localRecoveryArtifacts as Record<string, string>;
    const path = paths['prior-artifact']!;
    expect(await readFile(join(staged.input.cwd!, path))).toEqual(Buffer.from(recoveryArtifactText, 'utf8'));
    const remote = await fixture({ recoveryArtifact: 'unavailable' });
    expect(remote.input.startContext).not.toHaveProperty('localRecoveryArtifacts');
    expect(await remote.tool('get_resource').execute({ resource: 'artifact:prior-artifact' })).toMatchObject({
      resource: 'artifact:prior-artifact',
      text: recoveryArtifactText,
    });
  });
  it('keeps a successful native result intact when only its management report needs retry', async () => {
    const f = await fixture({ afterNativeFailures: 1 });
    await f.read('m1');
    const call = { toolCallId: 'write-once', toolName: 'write', input: { path: 'outputs/notice.md' } };
    await f.input.beforeToolCall!(call);
    await writeFile(join(f.input.cwd!, 'outputs/notice.md'), 'ACTUAL_OUTPUT');
    await expect(
      f.input.afterToolCall!({
        ...call,
        content: [{ type: 'text', text: 'Successfully wrote notice.md' }],
        isError: false,
      }),
    ).resolves.toBeUndefined();
    await f.observe();
    expect(f.nativeReports()).toBeGreaterThanOrEqual(2);
    await f.tool('report').execute({ state: 'ready', text: '通知已完成。' });
    expect((await f.done('通知已完成。')).report?.outcome).toBe('result');
  });
  it('seals one reply per assignment and deduplicates the successful tool-call retry', async () => {
    const f = await fixture();
    await f.read('m1');
    const report = f.tool('report');
    const submit = (text: string, toolCallId: string) =>
      report.execute({ state: 'ready', text }, undefined, { toolCallId });
    expect(await submit('中文通知', 'first')).toEqual({ recorded: true });
    expect(await submit('中文通知', 'first')).toEqual({ recorded: true });
    await expect(submit('改写', 'first')).rejects.toThrow('changed');
    await expect(submit('English notice', 'second')).rejects.toThrow('already');
    const observation = await f.done('');
    expect(observation.events.filter((event) => event.type === 'reply')).toHaveLength(1);
    expect(observation.report).toMatchObject({ replyId: 'first', text: '中文通知' });
  });
  it('lets the accepted answer be followed by native final text without granting further work or delivering twice', async () => {
    const f = await fixture();
    await f.read('m1');
    await f.tool('report').execute({ state: 'ready', text: 'The official answer.' });
    await expect(f.input.beforeModelRequest!()).resolves.toBeUndefined();
    await expect(
      f.input.beforeToolCall!({ toolCallId: 'late-write', toolName: 'write', input: {} }),
    ).rejects.toThrow(/already reported ready/);
    await f.reply('final-native', 'I submitted the answer.');
    const finished = await f.done('I submitted the answer.');
    expect(finished.report).toMatchObject({ outcome: 'result', text: 'The official answer.' });
    expect(finished.events.filter((event) => event.type === 'reply')).toHaveLength(1);
  });
  it('does not deliver tool activity or a standalone reference acknowledgement', async () => {
    const f = await fixture();
    await f.read('m1');
    await f.tool('report').execute({ state: 'ready', text: '中文通知' });
    await f.input.onEvent?.({ type: 'tool_end', toolName: 'read' });
    await f.read('ref');
    await f.reply('reference-ack', '已收到背景。');
    const o = await f.done('已收到背景。');
    expect(o.events.filter((e) => e.type === 'reply').map((e) => e.report?.text)).toEqual(['中文通知']);
    expect(o.report?.text).toBe('中文通知');
  });
  it('keeps repeated native replies outside business results', async () => {
    const f = await fixture();
    await f.read('m1');
    await f.reply('stable-entry', 'Hello.');
    await f.reply('stable-entry', 'Hello.');
    const observation = await f.done('Hello.');
    expect(observation.events.filter((e) => e.type === 'reply')).toEqual([]);
    expect(observation.report?.progressOnly).toBe(true);
  });
  it('freezes attachment bytes per accepted reply when a followup edits the same file', async () => {
    const f = await fixture();
    const output = join(f.input.cwd!, 'outputs', 'notice.md');
    await writeFile(join(f.input.cwd!, 'private-config.txt'), 'private');
    await writeFile(output, '中文通知');
    await writeFile(join(f.input.cwd!, 'outputs', 'first-only.txt'), '中文附件');
    await f.read('m1');
    await f.tool('report').execute({ state: 'ready', text: '中文通知' });
    await writeFile(output, 'English notice.');
    await f.read('m2');
    await f.tool('report').execute({ state: 'ready', text: 'English notice.' });
    const result = await f.done('English notice.');
    const replies = result.events.filter((e) => e.type === 'reply').map((e) => e.report!);
    expect(replies.map((reply) => reply.handledInputIds)).toEqual([['m1'], ['m2']]);
    expect(replies[0]!.artifacts.map((artifact) => artifact.text).sort()).toEqual(
      ['中文通知', '中文附件'].sort(),
    );
    expect(replies[0]!.artifacts.find((artifact) => artifact.text === '中文通知')!.contentHash).toBe(
      createHash('sha256').update('中文通知').digest('hex'),
    );
    expect(replies[1]!.artifacts.map(artifact => artifact.text)).toEqual(['English notice.']);
    expect(result.report!.artifacts).toEqual(replies[1]!.artifacts);
  });
  it('records a ready answer when authorized cleanup removed the empty outputs directory', async () => {
    const f = await fixture();
    await f.read('m1');
    await rmdir(join(f.input.cwd!, 'outputs'));
    await f.tool('report').execute({ state: 'ready', text: '已清理生成目录，本次没有需要交付的文件。' });
    const result = await f.done('已清理生成目录，本次没有需要交付的文件。');
    expect(result.state).toBe('result');
    expect(result.events.filter((event) => event.type === 'reply')).toHaveLength(1);
    expect(result.report).toMatchObject({
      outcome: 'result',
      readyReported: true,
      text: '已清理生成目录，本次没有需要交付的文件。',
      artifacts: [],
    });
  });
  it('seals a ready report even when its native final acknowledgement is empty', async () => {
    const f = await fixture();
    await f.read('m1');
    await f.reply('first', '中文通知');
    await f.read('m2');
    await f.tool('report').execute({ state: 'ready', text: 'English notice.' });
    await f.reply('second', '');
    const result = await f.done('');
    expect(result.events.filter((e) => e.type === 'reply')).toHaveLength(1);
    expect(result.report).toMatchObject({ readyReported: true, text: 'English notice.' });
  });
  it('does not mark a later read input handled when it produced no substantive answer', async () => {
    const f = await fixture();
    await f.read('m1');
    await f.tool('report').execute({ state: 'ready', text: '中文通知' });
    await f.read('m2');
    await f.reply('empty-second', '');
    const result = await f.done('');
    expect(result.report).toMatchObject({ progressOnly: true });
    expect(result.report?.readyReported).toBeUndefined();
    expect(result.events.filter((e) => e.type === 'reply').map((e) => e.report?.handledInputIds)).toEqual([
      ['m1'],
    ]);
  });
  it('does not turn a prior progress report and native final into a ready result', async () => {
    const f = await fixture();
    await f.read('m1');
    await f.tool('report').execute({ state: 'progress', text: '已核对第一份资料，正在整理。' });
    await f.reply('progress-end', '资料已整理完成，通知如下。');
    const o = await f.done('资料已整理完成，通知如下。');
    expect(o.report).toMatchObject({ progressOnly: true, text: '已核对第一份资料，正在整理。' });
    expect(o.events.filter((e) => e.type === 'reply')).toEqual([]);
  });
  it('still records progress without inventing a final answer when no final message exists', async () => {
    const f = await fixture();
    await f.read('m1');
    await f.tool('report').execute({ state: 'progress', text: '仍在处理。' });
    const o = await f.done('');
    expect(o.report?.progressOnly).toBe(true);
    expect(o.events.filter((e) => e.type === 'reply')).toEqual([]);
  });
  it('leaves the assignment open when necessary attached work is still running', async () => {
    const f = await fixture({ awaitingWork: true });
    await f.read('m1');
    expect(
      await f.tool('report').execute({ state: 'ready', text: '中文初稿已完成；后台仍在整理英文版。' }),
    ).toMatchObject({ recorded: false });
    await f.reply('stage-answer', '中文初稿已完成；后台仍在整理英文版。');
    const observation = await f.observe();
    expect(observation.state).toBe('running');
    expect(observation.report).toBeUndefined();
    expect(observation.events.filter((e) => e.type === 'reply')).toHaveLength(0);
  });
  it('retains nonblocking material questions and distinct scope authorization', async () => {
    const f = await fixture();
    await f.read('m1');
    expect(await f.tool('report').execute({ state: 'progress', question: '代号是什么？' })).toMatchObject({
      blocking: false,
    });
    await f.reply('question', '代号是什么？');
    const o = await f.done('代号是什么？');
    expect(o.report?.outcome).toBe('paused');
    expect(o.events.filter((e) => e.type === 'reply')).toEqual([]);
    const g = await fixture();
    await g
      .tool('request_decision')
      .execute({ question: '允许读取额外目录吗？', requestedScope: ['files:extra'] });
    expect((await g.done('等待批准')).report?.issue?.kind).toBe('scope_change');
  });
  it('keeps a stage answer private while a material question remains owned by T', async () => {
    const f = await fixture({ awaitingWork: true });
    await f.read('m1');
    await f.tool('report').execute({ state: 'progress', question: '缺少会议代号，请补充。' });
    await f.reply('stage-with-question', '中文通知草稿已完成；会议代号等待补充。');
    const waiting = await f.done('中文通知草稿已完成；会议代号等待补充。');
    expect(waiting.events.filter((e) => e.type === 'reply')).toEqual([]);
    expect(waiting.report?.outcome).toBe('paused');
    expect(waiting.report?.issue?.question).toBe('缺少会议代号，请补充。');
  });
  it('can report ready after a new real work input without a question-closing tool', async () => {
    const f = await fixture();
    await f.read('m1');
    await f.tool('report').execute({ state: 'progress', question: '代号是什么？' });
    await f.reply('question-only', '代号是什么？');
    await f.read('m2');
    await f.tool('report').execute({ state: 'ready', text: '已使用补充的代号，中文初稿完成。' });
    const result = await f.done('已使用补充的代号，中文初稿完成。');
    expect(result.events.filter((e) => e.type === 'reply')).toHaveLength(1);
    expect(result.report).toMatchObject({ readyReported: true, text: '已使用补充的代号，中文初稿完成。' });
  });
  it('exposes only usable tools and retains shared-write compatibility without a native grant', async () => {
    const f = await fixture({ allowed: false, managed: false });
    const names = f.input.tools!.map((t) => t.name);
    expect(names).toEqual(['input_handback', 'request_decision', 'report']);
    expect(f.input.managedWorkTools ?? []).toEqual([]);
    // A request may lead to Q authorization; it never grants access by itself.
    expect(f.input.requestMemory).toBeTypeOf('function');
    const full = await fixture({ managed: true });
    const extensionNames = full.input.managedWorkTools!.map((tool) => tool.name);
    expect(extensionNames).toEqual([
      'run_job',
      'spawn_subagent',
      'read_work',
      'send_subagent_input',
      'stop_work',
    ]);
    expect(full.input.tools!.filter((tool) => extensionNames.includes(tool.name))).toEqual([]);
    expect(full.tool('report').schema.properties as Record<string, unknown>).not.toHaveProperty(
      'handledInputIds',
    );
    expect(full.tool('publish').schema.required).toEqual(['path']);
    expect(full.input.tools!.map((t) => t.name)).not.toEqual(
      expect.arrayContaining(['request_input', 'request_scope', 'report_progress', 'report_result']),
    );
    const compatible = await fixture({ native: false });
    expect(compatible.input.managedWorkTools ?? []).toEqual([]);
    expect(compatible.tool('publish').schema.required).toEqual(['name', 'text']);
    expect(compatible.input.tools!.map((t) => t.name)).not.toContain('run_job');
  });
});
