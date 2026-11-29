import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { it, expect } from 'vitest';
import { attachRuntimeNodeControl } from '../../src/runtime/http.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { WorkspaceNodeBroker } from '../../src/runtime/workspace-node.js';
import { NodeControlBroker, type NodeControlRecord, type NodeHeartbeat } from '../../src/runtime/adapters/execution/node-broker.js';
import type { WorkerBridge, WorkerPlacement } from '../../src/kernel/execution/contracts.js';

it('pushes committed commands and live workspace requests, reconciling lost and acknowledged deliveries on reconnect', async () => {
  const database = new KernelDatabase(':memory:');
  const broker = new NodeControlBroker({
    records: database.repository<NodeControlRecord>('node_commands'), uow: database,
    clock: { now: () => new Date().toISOString() }, ids: { next: () => crypto.randomUUID() },
    bridge: {} as WorkerBridge,
  });
  const workspaceNodes = new WorkspaceNodeBroker();
  const http = createServer();
  const close = attachRuntimeNodeControl(http, {
    authenticateNode: (id, token) => id === 'edge' && token === 'isolated-test-token',
    nodeHeartbeat: (id, value) => broker.heartbeat(id, value as NodeHeartbeat),
    nodeEvents: (id, value) => broker.receive(id, value as NodeHeartbeat),
    watchNodeCommands: (id, notify) => broker.watchCommands(id, notify),
    takeNodeCommands: (id, sent) => broker.takeForConnection(id, sent),
    workspaceNodes,
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Test listener unavailable');
  const endpoint = `ws://127.0.0.1:${address.port}/v1/nodes/edge/control`;
  const sockets: WebSocket[] = [];
  async function connect(bootId = 'stable-boot') {
    const socket = new WebSocket(endpoint, { headers: { Authorization: 'Bearer isolated-test-token' } });
    sockets.push(socket);
    const frames: Array<{ type: string; id?: string; command?: { id: string }; request?: { requestId: string } }> = [];
    socket.on('message', data => frames.push(JSON.parse(data.toString())));
    await once(socket, 'open');
    function send(frame: unknown) { socket.send(JSON.stringify(frame)); }
    send({ type: 'heartbeat', id: 'hello', workspace: true, body: { bootId } });
    await expect.poll(() => frames[0]?.id).toBe('hello');
    return { socket, frames, send };
  }
  const placement: WorkerPlacement = { nodeId: 'edge', harness: 'pi' };
  try {
    const denied = new WebSocket(endpoint, { headers: { Authorization: 'Bearer wrong' } });
    await expect(once(denied, 'open')).rejects.toThrow('401');
    const first = await connect();
    expect(() => database.run(() => {
      void broker.deliverInput('assignment', placement, { id: 'rolled-back', text: 'Discarded' });
      throw new Error('rollback');
    })).toThrow('rollback');
    const pending = await broker.deliverInput('assignment', placement, { id: 'remaining', text: 'Continue' });
    await expect.poll(() => first.frames[1]?.command?.id).toBe(pending.commandId);
    const workspaceResult = workspaceNodes.resolveRoot('edge', { rootPath: '/test' });
    await expect.poll(() => first.frames[2]?.type).toBe('workspace');
    const request = first.frames[2].request!;
    // Lose the replies for both offers. Another authenticated connection takes over the same daemon.
    const next = await connect();
    await expect.poll(() => next.frames.some(frame => frame.command?.id === pending.commandId)).toBe(true);
    expect(next.frames.find(frame => frame.type === 'workspace')?.request?.requestId).toBe(request.requestId);
    workspaceNodes.receive('edge', request.requestId, { result: { rootPath: '/test' } });
    expect(await workspaceResult).toBe('/test');
    next.send({ type: 'events', id: 'input-ack', body: { receipts: [{
      commandId: pending.commandId, assignmentId: 'assignment', stage: 'delivered', scope: 'local_assignment',
    }] } });
    await expect.poll(() => next.frames.some(frame => frame.id === 'input-ack')).toBe(true);
    for (const bootId of ['stable-boot', 'restarted-daemon']) {
      const resumed = await connect(bootId);
      const stopped = await broker.requestStop('assignment-' + bootId, placement);
      await expect.poll(() => resumed.frames.some(frame => frame.command?.id === stopped.commandId)).toBe(true);
      expect(resumed.frames.some(frame => frame.command?.id === pending.commandId)).toBe(false);
      expect(broker.listCommands().find(value => value.id === pending.commandId)?.receipt?.stage).toBe('delivered');
    }
    expect(broker.listCommands().some(value => value.payload.input?.id === 'rolled-back')).toBe(false);
  } finally {
    for (const socket of sockets) socket.terminate();
    close();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await delay(0);
    database.close();
  }
});
