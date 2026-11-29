import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { PiWorkerGateway } from '../../src/runtime/adapters/execution/pi-gateway.js';
import type { AssignmentExecutionSpec } from '../../src/kernel/execution/contracts.js';
import type { WorkerReport, WorkerStart } from '../../src/adapters/harness/types.js';
import { visibleWorkerStartContext } from '../../src/adapters/harness/input-content.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
async function fixture(
  readResources = ['input'],
  artifactReader?: NonNullable<
    import('../../src/kernel/execution/contracts.js').WorkerBridge['readArtifact']
  >,
  configure?: (spec: AssignmentExecutionSpec) => void,
) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-controlled-pi-'));
  await mkdir(join(root, 'input'));
  await writeFile(join(root, 'input', 'source.txt'), 'SOURCE-42: real authorized content');
  await writeFile(join(root, 'private.txt'), 'private');
  let native!: WorkerStart;
  let finish!: (report: WorkerReport) => void;
  const completion = new Promise<WorkerReport>((resolve) => {
    finish = resolve;
  });
  const sessionRef = join(root, 'native.jsonl');
  const gateway = new PiWorkerGateway({
    nodeId: 'host',
    dataDir: join(root, 'data'),
    artifactRoot: join(root, 'artifacts'),
    resources: { input: join(root, 'input') },
    modelProfiles: { default: { provider: 'fixture', model: 'fixture' } },
    agentProfiles: { default: { id: 'default', revision: '1' } },
    bridge: {
      readArtifact: artifactReader,
      checkActive: async () => true,
      requestMemory: async () => [],
      proposeLearning: async () => ({ id: 'learning', state: 'candidate' }),
      delegate: async () => ({ id: 'dependency', state: 'requested' }),
    },
    harnessFactory: () => ({
      start: async (input) => {
        native = input;
        return {
          sessionRef,
          completion,
          addInput: async () => ({ delivery: 'queued' }),
          stop: async () => {
            finish({ status: 'stopped', text: 'Stopped fixture', sessionRef });
          },
          dispose: () => {},
        };
      },
    }),
  });
  cleanups.push(async () => {
    await gateway.close();
    const prefix = resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/') + 'x-agent-controlled-pi-';
    if (!resolve(root).startsWith(prefix)) throw new Error('Unexpected fixture cleanup');
    await rm(root, { recursive: true, force: true });
  });
  const spec: AssignmentExecutionSpec = {
    taskId: 'task',
    workerId: 'worker',
    assignmentId: 'assignment',
    epoch: 1,
    placement: { nodeId: 'host', harness: 'pi' },
    modelProfileId: 'default',
    criteria: ['summarize actual source'],
    inputs: [{ id: 'initial-request', text: 'Read files:inbox/source.txt' }],
    memory: [],
    authorization: {
      readResources,
      writeResources: ['artifacts'],
      httpOrigins: [],
      allowMemory: false,
      allowLearning: false,
      allowDelegation: false,
      externalPeers: [],
    },
  };
  configure?.(spec);
  await gateway.start(spec);
  return {
    root,
    gateway,
    spec,
    native,
    finish: (text = 'Result') => finish({ status: 'completed', text, sessionRef }),
  };
}
describe('controlled Pi tools and portable context', () => {
  it('publishes named text once and rejects a workspace path from a restricted Worker', async () => {
    const { native } = await fixture();
    expect(native.systemPrompt).toContain('text form of mcp__x_agent__publish');
    expect(native.systemPrompt).not.toContain('outputs/ for automatic collection');
    expect(native.systemPrompt).not.toContain('Use propose_learning');
    const tools = native.tools!;
    const removed = ['list_files', 'read_file', 'read_artifact', 'write_artifact', 'publish_artifact', 'http_read'];
    expect(tools.filter(tool => removed.includes(tool.name))).toHaveLength(0);
    const publish = tools.find(tool => tool.name === 'publish')!;
    const input = { name: 'deliverable-01.txt', text: 'Finished' };
    const first = await publish.execute(input);
    expect(first).toMatchObject({ published: true, artifact: { id: expect.any(String), name: input.name } });
    expect(await publish.execute(input)).toEqual(first);
    await expect(publish.execute({ path: 'private.txt', ...input })).rejects.toThrow();
    await expect(publish.execute({ ...input, name: 'outside/test.txt' })).rejects.toThrow();
  });

  it('offers an explicitly referenced same-task artifact to a native Worker with no inbox grant', async () => {
    const { native } = await fixture([], async (_spec, id) => ({ id, name: 'previous.md', text: 'prior note' }), spec => {
      spec.authorization.nativeAgent = { profileId: 'default', revision: '1', trust: 'trusted-native' };
      spec.inputs = [{ id: 'use-saved', text: 'Read artifact:previous before continuing.' }];
    });
    const read = native.tools!.find(tool => tool.name === 'get_resource')!;
    expect(await read.execute({ resource: 'artifact:previous' })).toEqual({ resource: 'artifact:previous', text: 'prior note' });
    await expect(read.execute({ resource: 'files:inbox/' })).rejects.toThrow(/authorized/i);
  });
  it('shows a native Worker the local inbox path only when its input actually references that material', async () => {
    const configure = (spec: AssignmentExecutionSpec) => {
      spec.authorization.nativeAgent = { profileId: 'default', revision: '1', trust: 'trusted-native' };
    };
    const requested = await fixture(['input'], undefined, configure);
    expect(visibleWorkerStartContext(requested.native.startContext).localMaterialPaths)
      .toEqual({ 'files:inbox/': join(requested.root, 'input') });
    const ordinary = await fixture(['input'], undefined, spec => {
      configure(spec);
      spec.inputs = [{ id: 'hello', text: 'Hello' }];
    });
    expect(visibleWorkerStartContext(ordinary.native.startContext)).not.toHaveProperty('localMaterialPaths');
    const withoutResources = await fixture([], undefined, spec => {
      configure(spec);
      spec.inputs = [{ id: 'hello', text: 'Hello' }];
      spec.authorization.writeResources = [];
    });
    expect(withoutResources.native.systemPrompt).not.toContain('mcp__x_agent__get_resource');
    expect(withoutResources.native.systemPrompt).not.toContain('mcp__x_agent__publish');
  });
  it('reads recovery artifacts through the central resolver and captures their actual material as evidence', async () => {
    const { native, gateway, spec, finish } = await fixture([], async (value, id) => {
      expect(value.taskId).toBe('task');
      if (id !== 'old-draft') throw new Error('Artifact is outside this Task');
      return { id, name: 'old.md', text: 'Canonical previous draft, value 42' };
    });
    expect(native.systemPrompt).toContain('mcp__x_agent__get_resource');
    const tool = native.tools!.find((tool) => tool.name === 'get_resource')!;
    expect(await tool.execute({ resource: 'artifact:old-draft' })).toMatchObject({
      resource: 'artifact:old-draft',
      text: 'Canonical previous draft, value 42',
    });
    await expect(tool.execute({ resource: 'artifact:other-task' })).rejects.toThrow('outside this Task');
    finish();
    let observed = await gateway.observe(spec.assignmentId, spec.placement);
    for (let i = 0; !observed.report && i < 50; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      observed = await gateway.observe(spec.assignmentId, spec.placement);
    }
    expect(observed.report!.sources![0]!.resource).toBe('artifact:old-draft');
    expect(observed.report!.sources![0]!.text).toBe('Canonical previous draft, value 42');
  });
  it('explains and safely normalizes contextual file names while capturing actual source bytes', async () => {
    const { root, gateway, spec, native, finish } = await fixture();
    expect(native.startContext).toMatchObject({ authorization: { readResources: ['input'] } });
    expect(native.systemPrompt).toContain('supplied files: or artifact: references');
    const read = native.tools!.find((tool) => tool.name === 'get_resource')!;
    expect(await read.execute({ resource: 'files:inbox/source.txt' })).toMatchObject({
      text: await readFile(join(root, 'input', 'source.txt'), 'utf8'),
    });
    expect(await read.execute({ resource: 'files:inbox/' })).toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ name: 'source.txt', resource: 'files:inbox/source.txt' })]),
    });
    await expect(read.execute({ resource: 'files:inbox/../private.txt' })).rejects.toThrow();
    await expect(read.execute({ resource: 'files:other/source.txt' })).rejects.toThrow();
    finish();
    let observation = await gateway.observe(spec.assignmentId, spec.placement);
    for (let i = 0; !observation.report && i < 50; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      observation = await gateway.observe(spec.assignmentId, spec.placement);
    }
    const source = observation.report!.sources![0]!;
    expect(source.nodeId).toBe('host');
    expect(source.resource).toBe('files:input/source.txt');
    expect(source.contentHash).toBe(
      createHash('sha256').update('SOURCE-42: real authorized content').digest('hex'),
    );
    expect(source.text).toBe('SOURCE-42: real authorized content');
  });
  it('does not expose shared file tools when no resource is granted, even for recognized aliases', async () => {
    const { native } = await fixture([]);
    expect(native.startContext).toMatchObject({ authorization: { readResources: [] } });
    expect(native.tools!.map((tool) => tool.name)).not.toContain('get_resource');
  });
  it('returns large authorized reads with bounded evidence snapshots and preserves prior source facts', async () => {
    const { root, native, gateway, spec, finish } = await fixture();
    const first = 'a'.repeat(600_000),
      second = 'b'.repeat(600_000);
    await writeFile(join(root, 'input', 'first.txt'), first);
    await writeFile(join(root, 'input', 'second.txt'), second);
    const read = native.tools!.find((tool) => tool.name === 'get_resource')!;
    expect(await read.execute({ resource: 'files:inbox/first.txt' })).toMatchObject({ text: first });
    const journalPath = join(
      root,
      'data',
      'execution-journal',
      createHash('sha256').update(spec.assignmentId).digest('hex') + '.json',
    );
    const priorSource = JSON.parse(await readFile(journalPath, 'utf8')).sources[0];
    expect(await read.execute({ resource: 'files:inbox/second.txt' })).toMatchObject({ text: second });
    native.onEvent?.({ type: 'tool_end', toolName: 'mcp__x_agent__get_resource' });
    finish('Both large sources were read.');
    let observed = await gateway.observe(spec.assignmentId, spec.placement);
    for (let i = 0; !observed.report && i < 50; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      observed = await gateway.observe(spec.assignmentId, spec.placement);
    }
    expect(observed.report!.outcome).toBe('result');
    expect(observed.report!.issue).toBeUndefined();
    expect(observed.events?.some((event) => event.type === 'needs_decision')).toBe(false);
    expect(observed.report!.sources).toHaveLength(2);
    expect(observed.report!.sources![0]).toEqual(priorSource);
    expect(observed.report!.sources!.map((source) => source.resource)).toEqual([
      'files:input/first.txt',
      'files:input/second.txt',
    ]);
    expect(
      observed.report!.sources!.reduce((total, source) => total + Buffer.byteLength(source.text), 0),
    ).toBeLessThanOrEqual(1_000_000);
    for (const source of observed.report!.sources!) {
      expect(source.text).toContain('Evidence snapshot excerpt');
      expect(source.contentHash).toBe(createHash('sha256').update(source.text).digest('hex'));
    }
    const journal = JSON.parse(await readFile(journalPath, 'utf8'));
    expect(journal.sourceReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resource: 'files:input/first.txt',
          contentHash: createHash('sha256').update(first).digest('hex'),
          bytes: 600_000,
        }),
        expect.objectContaining({
          resource: 'files:input/second.txt',
          contentHash: createHash('sha256').update(second).digest('hex'),
          bytes: 600_000,
        }),
      ]),
    );
  });
});
