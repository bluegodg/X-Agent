import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createRuntime } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import { ArtifactStore } from '../../src/runtime/adapters/artifacts.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

const caps = {
  persistentSession: true,
  liveInput: true,
  structuredIssues: true,
  memoryRequest: true,
  learningProposal: true,
  cooperativeStop: true,
  detachable: true,
};
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it('publishes raw bytes from an authenticated active node and still downloads them after Host restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-artifact-binary-'));
  const config = runtimeConfig({
    X_AGENT_ID: 'artifact-roundtrip',
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: 'isolated-artifact-owner-token',
    X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'materials'),
  });
  let runtime = await createRuntime(config);
  let server = createRuntimeHttp(runtime.api, config.token);
  try {
    const nodeToken = 'isolated-binary-node-token';
    runtime.api.registerNode({
      id: 'edge',
      token: nodeToken,
      roles: ['harness'],
      harnesses: ['pi'],
      resources: ['input', 'artifacts'],
    });
    await runtime.api.nodeHeartbeat('edge', {
      bootId: 'example',
      harnesses: ['pi'],
      roles: ['harness'],
      resources: ['input', 'artifacts'],
      agentProfiles: [{ id: 'default', revision: '1', harness: 'pi' }],
      harnessCapabilities: { pi: caps },
    });
    const task = runtime.api.createTask({
      sourceId: 'binary-request',
      text: 'Prepare an image',
      nodeId: 'edge',
      harness: 'pi',
    }) as Task;
    await runtime.api.tick();
    const execution = runtime.services.execution.listExecutions(task.id)[0]!;
    expect(execution.placement.nodeId).toBe('edge');
    const binding = new URLSearchParams({ assignmentId: execution.id, epoch: String(execution.epoch) });
    const name = '作品.png';
    const content = Buffer.alloc(5_300_000, 0xfb);
    content.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const metadata = new URLSearchParams(binding);
    metadata.set('name', name);
    metadata.set('mediaType', 'image/png');
    metadata.set('contentHash', hash(content));
    const upload = (query: URLSearchParams, token = nodeToken) =>
      server.inject({
        method: 'POST',
        url: `/v1/nodes/edge/artifacts?${query}`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        payload: content,
      });
    expect((await upload(metadata, 'wrong')).statusCode).toBe(401);
    const wrongHash = new URLSearchParams(metadata);
    wrongHash.set('contentHash', '0'.repeat(64));
    expect((await upload(wrongHash)).statusCode).toBeGreaterThanOrEqual(400);
    const wrongEpoch = new URLSearchParams(metadata);
    wrongEpoch.set('epoch', String(execution.epoch + 1));
    expect((await upload(wrongEpoch)).statusCode).toBeGreaterThanOrEqual(400);
    const response = await upload(metadata);
    expect(response.statusCode, response.body).toBe(200);
    const ref = response.json();
    expect(ref).toMatchObject({
      name,
      mediaType: 'image/png',
      contentHash: hash(content),
      bytes: content.length,
      taskId: task.id,
      assignmentId: execution.id,
    });
    expect(ref).not.toHaveProperty('locator');
    expect((await upload(metadata)).json().id).toBe(ref.id);
    const workerRead = await server.inject({
      url: `/v1/nodes/edge/artifacts/${ref.id}?${binding}`,
      headers: { authorization: `Bearer ${nodeToken}` },
    });
    expect(workerRead.statusCode, workerRead.statusCode === 200 ? '' : workerRead.body).toBe(200);
    expect(workerRead.headers['x-artifact-name']).toBe(encodeURIComponent(name));
    expect(workerRead.headers['x-content-sha256']).toBe(ref.contentHash);
    expect(hash(workerRead.rawPayload)).toBe(ref.contentHash);
    await expect(runtime.api.artifact(ref.id)).rejects.toThrow(/binary/i);
    await server.close();
    await runtime.api.close();
    runtime = await createRuntime(config);
    server = createRuntimeHttp(runtime.api, config.token);
    expect(
      (
        await server.inject({
          url: `/v1/artifacts/${ref.id}`,
          headers: { authorization: `Bearer ${nodeToken}` },
        })
      ).statusCode,
    ).toBe(401);
    const ownerRead = await server.inject({
      url: `/v1/artifacts/${ref.id}`,
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(ownerRead.statusCode, ownerRead.statusCode === 200 ? '' : ownerRead.body).toBe(200);
    expect(ownerRead.headers['content-type']).toBe('image/png');
    expect(hash(ownerRead.rawPayload)).toBe(ref.contentHash);
  } finally {
    await server.close();
    await runtime.api.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('deduplicates concurrent publications and detects corruption before returning stored attachment bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-artifact-integrity-'));
  const database = new KernelDatabase(join(root, 'metadata.sqlite'));
  try {
    const store = new ArtifactStore(join(root, 'files'), database.repository('artifacts'), {
      next: randomUUID,
    });
    const body = Buffer.from([0, 255, 128]);
    const save = () => store.putBytes('task', 'assignment', 'blob', body, 'application/octet-stream');
    const [original, replayed] = await Promise.all([save(), save()]);
    expect(original.id).toBe(replayed.id);
    expect(store.list()).toHaveLength(1);
    await expect(store.putBytes('task', 'assignment', 'wrong.txt', body, 'text/plain')).rejects.toThrow(
      /UTF-8/,
    );
    await writeFile(original.location, Buffer.from([0, 255, 192]));
    await expect(store.bytes(original.id)).rejects.toThrow(/recorded evidence/);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
