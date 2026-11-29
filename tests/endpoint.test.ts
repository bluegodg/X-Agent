import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { Store } from '../src/storage/store.js';
import { EndpointService } from '../src/endpoint/index.js';
import { executeFileAction, resolveBoundedPath } from '../src/connectors/files.js';
import { DirectoryObserver } from '../src/connectors/directory.js';
import { runEndpoint } from '../src/endpoint/main.js';

const stores: Store[] = [];
const directories: string[] = [];
const servers: Server[] = [];
const store = (): Store => {
  const result = new Store(':memory:');
  stores.push(result);
  return result;
};
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  for (const item of stores.splice(0)) item.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('device facts and safe execution', () => {
  it('retains offline work and never blindly redelivers an in-flight action across restart', () => {
    let now = 100_000;
    const database = store();
    const service = new EndpointService({ store: database, now: () => now, offlineAfterMs: 1_000 });
    service.registerDevice({ id: 'laptop', capabilities: ['read_file'] });
    const first = service.enqueue({
      id: 'action-1',
      taskId: 'task-1',
      runId: 'run-1',
      deviceId: 'laptop',
      kind: 'read_file',
      args: { path: 'document.md' },
    });
    expect(service.poll('laptop')).toEqual([]);
    service.heartbeat('laptop', { bootId: 'boot-1' });
    expect(service.poll('laptop')).toHaveLength(1);
    expect(service.poll('laptop')).toEqual([]);
    now += 2_000;
    expect(service.isOnline('laptop')).toBe(false);
    const restarted = new EndpointService({ store: database, now: () => now });
    restarted.recover();
    expect(restarted.getAction(first.id)?.state).toBe('uncertain');
    restarted.heartbeat('laptop', { bootId: 'boot-2' });
    expect(restarted.poll('laptop')).toEqual([]);
    const retried = restarted.retryUncertain(first.id, 'action-2');
    expect(retried.id).not.toBe(first.id);
    expect(restarted.getAction(first.id)?.state).toBe('uncertain');
    expect(restarted.poll('laptop').map((action) => action.id)).toEqual(['action-2']);
    // A late result still belongs to the original action/run.
    restarted.ack('laptop', {
      actionId: first.id,
      bootId: 'boot-1',
      status: 'succeeded',
      result: { content: 'original' },
    });
    expect(restarted.getAction(first.id)?.result).toEqual({ content: 'original' });
    expect(restarted.getAction(retried.id)?.state).toBe('delivered');
  });

  it('checks device identity, supported actions, receipt identity and authorization expiry', () => {
    const service = new EndpointService({ store: store(), now: () => 100 });
    service.registerDevice({ id: 'one', capabilities: ['read_file'] });
    service.registerDevice({ id: 'two', capabilities: ['read_file'] });
    expect(() =>
      service.enqueue({ taskId: 't', runId: 'r', deviceId: 'one', kind: 'write_file', args: { path: 'a' } }),
    ).toThrow(/support/);
    expect(() =>
      service.enqueue({
        taskId: 't',
        runId: 'r',
        deviceId: 'one',
        kind: 'read_file',
        args: { path: 'a' },
        grant: { expiresAt: 99 },
      }),
    ).toThrow(/expired/);
    const action = service.enqueue({
      taskId: 't',
      runId: 'r',
      deviceId: 'one',
      kind: 'read_file',
      args: { path: 'a' },
    });
    expect(() => service.ack('one', { actionId: action.id, status: 'succeeded' })).toThrow(/delivered/);
    service.heartbeat('one', { bootId: 'boot-one' });
    service.poll('one');
    expect(() => service.ack('two', { actionId: action.id, status: 'succeeded' })).toThrow(/Unknown/);
    expect(() =>
      service.ack('one', { actionId: action.id, bootId: 'other-boot', status: 'succeeded' }),
    ).toThrow(/another device/);
    service.heartbeat('one', { bootId: 'boot-one', capabilities: ['read_file', 'write_file'] });
    expect(service.getDevice('one')?.capabilities).toEqual(['read_file']);
  });

  it('revokes queued work on stop without claiming an already delivered action stopped', () => {
    const service = new EndpointService({ store: store() });
    service.registerDevice({ id: 'laptop', capabilities: ['read_file'] });
    service.heartbeat('laptop', { bootId: 'boot' });
    const delivered = service.enqueue({
      taskId: 'task',
      runId: 'run',
      deviceId: 'laptop',
      kind: 'read_file',
      args: { path: 'already-sent.md' },
    });
    service.poll('laptop');
    const queued = service.enqueue({
      taskId: 'task',
      runId: 'run',
      deviceId: 'laptop',
      kind: 'read_file',
      args: { path: 'not-sent.md' },
    });
    expect(service.cancelQueued('task', 'run')).toBe(1);
    expect(service.getAction(delivered.id)?.state).toBe('delivered');
    expect(service.getAction(queued.id)?.state).toBe('cancelled');
    expect(service.poll('laptop')).toEqual([]);
    expect(() => service.ack('laptop', { actionId: queued.id, status: 'succeeded' })).toThrow(/cancelled/);
    service.ack('laptop', {
      actionId: delivered.id,
      bootId: 'boot',
      status: 'succeeded',
      result: 'actual late fact',
    });
    expect(service.getAction(delivered.id)?.state).toBe('succeeded');
  });

  it('executes actual local files and rejects traversal, junction escapes and grants outside local roots', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'x-agent-device-'));
    directories.push(directory);
    const root = path.join(directory, 'authorized');
    const outside = path.join(directory, 'outside');
    await mkdir(root);
    await mkdir(outside);
    await writeFile(path.join(root, 'note.md'), 'local information');
    await writeFile(path.join(outside, 'private.md'), 'not authorized');
    const policy = { readRoots: [root], writeRoots: [root] };
    const result = await executeFileAction({ kind: 'read_file', args: { path: 'note.md' } }, policy);
    expect(result).toMatchObject({ content: 'local information' });
    await expect(
      executeFileAction({ kind: 'read_file', args: { path: '../outside/private.md' } }, policy),
    ).rejects.toThrow(/outside/);
    await expect(
      executeFileAction({ kind: 'write_file', args: { path: '../outside/new.md', content: 'no' } }, policy),
    ).rejects.toThrow(/outside/);
    await symlink(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(resolveBoundedPath(path.join(root, 'escape', 'private.md'), [root])).rejects.toThrow(
      /outside/,
    );
    await expect(
      executeFileAction(
        {
          kind: 'read_file',
          args: { path: path.join(outside, 'private.md') },
          grant: { readRoots: [outside] },
        },
        policy,
      ),
    ).rejects.toThrow(/outside/);
    await executeFileAction(
      { kind: 'write_file', args: { path: 'reports/summary.md', content: 'summary' } },
      policy,
    );
    expect(await readFile(path.join(root, 'reports', 'summary.md'), 'utf8')).toBe('summary');
  });

  it('checkpoints actual directory observations only after handler acceptance', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'x-agent-observer-'));
    directories.push(directory);
    const file = path.join(directory, 'report.md');
    await writeFile(file, 'report v1');
    const database = store();
    let reject = true;
    const ids: string[] = [];
    const observer = new DirectoryObserver({
      id: 'sources',
      root: directory,
      store: database,
      onObservation: async (event) => {
        ids.push(event.id);
        if (reject) throw new Error('Host temporarily unavailable');
      },
    });
    await expect(observer.scan()).rejects.toThrow(/unavailable/);
    reject = false;
    expect(await observer.scan()).toBe(1);
    expect(ids[0]).toBe(ids[1]);
    expect(await observer.scan()).toBe(0);
    await writeFile(file, 'report v2');
    expect(await observer.scan()).toBe(1);
    const restarted = new DirectoryObserver({
      id: 'sources',
      root: directory,
      store: database,
      onObservation: async (event) => {
        ids.push(event.id);
      },
    });
    expect(await restarted.scan()).toBe(0);
  });

  it('runs the actual endpoint loop over HTTP, retains a lost acknowledgement, and executes a local file', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'x-agent-edge-http-'));
    directories.push(directory);
    const root = path.join(directory, 'files');
    await mkdir(root);
    const service = new EndpointService({ store: store() });
    service.registerDevice({ id: 'laptop', capabilities: ['read_file', 'write_file', 'list_files'] });
    let lostFirstAck = false;
    const server = createServer(async (request, response) => {
      if (request.headers.authorization !== 'Bearer device-test-secret') {
        response.writeHead(401).end();
        return;
      }
      let text = '';
      for await (const chunk of request) text += String(chunk);
      const body = JSON.parse(text || '{}');
      let result: unknown;
      try {
        if (request.url?.endsWith('/heartbeat')) result = service.heartbeat('laptop', body);
        else if (request.url?.endsWith('/poll')) result = { actions: service.poll('laptop') };
        else if (request.url?.endsWith('/ack')) {
          result = service.ack('laptop', body);
          if (!lostFirstAck) {
            lostFirstAck = true;
            response.destroy();
            return;
          }
        } else {
          response.writeHead(404).end();
          return;
        }
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(result));
      } catch {
        response.writeHead(400).end('{}');
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server address');
    const action = service.enqueue({
      taskId: 'task',
      runId: 'run',
      deviceId: 'laptop',
      kind: 'write_file',
      args: { path: 'result.md', content: 'Produced on the personal device' },
      grant: { writeRoots: [root] },
    });
    const controller = new AbortController();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const running = runEndpoint({
      hostUrl: `http://127.0.0.1:${address.port}`,
      deviceId: 'laptop',
      token: 'device-test-secret',
      root,
      stateDirectory: path.join(directory, 'journal'),
      pollIntervalMs: 10,
      signal: controller.signal,
    });
    try {
      await vi.waitFor(
        () => {
          expect(service.getAction(action.id)?.state).toBe('succeeded');
          expect(lostFirstAck).toBe(true);
        },
        { timeout: 3_000, interval: 15 },
      );
      await vi.waitFor(
        async () => {
          expect(JSON.parse(await readFile(path.join(directory, 'journal', 'journal.json'), 'utf8'))).toEqual(
            {},
          );
        },
        { timeout: 3_000, interval: 15 },
      );
      expect(await readFile(path.join(root, 'result.md'), 'utf8')).toBe('Produced on the personal device');
      expect(service.listActions()).toHaveLength(1);
    } finally {
      controller.abort();
      await running;
      errors.mockRestore();
    }
  });
});
