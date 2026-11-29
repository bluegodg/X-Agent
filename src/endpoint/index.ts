import { randomUUID } from 'node:crypto';
import type { DurableStore } from '../communication/index.js';

export type DeviceActionKind = 'read_file' | 'write_file' | 'list_files';
export interface Device {
  id: string;
  name?: string;
  capabilities: DeviceActionKind[];
  /** Upper bound admitted by the owner; heartbeat may report fewer capabilities. */
  allowedCapabilities?: DeviceActionKind[];
  bootId?: string;
  lastSeenAt?: number;
}
export interface ActionGrant {
  readRoots?: string[];
  writeRoots?: string[];
  expiresAt?: number;
}
export interface DeviceAction {
  id: string;
  taskId: string;
  runId: string;
  deviceId: string;
  kind: DeviceActionKind;
  args: Record<string, unknown>;
  grant?: ActionGrant;
  state: 'queued' | 'delivered' | 'succeeded' | 'failed' | 'uncertain' | 'cancelled';
  createdAt: number;
  deliveredAt?: number;
  completedAt?: number;
  deliveryBootId?: string;
  result?: unknown;
  error?: string;
}
export interface DeviceReceipt {
  actionId: string;
  bootId?: string;
  status: 'succeeded' | 'failed' | 'uncertain';
  result?: unknown;
  error?: string;
}
export interface EndpointOptions {
  store: DurableStore;
  now?: () => number;
  offlineAfterMs?: number;
  onResult?: (action: DeviceAction) => void;
  onOnline?: (device: Device) => void;
}

const DEVICES = 'endpoint.devices';
const ACTIONS = 'endpoint.actions';
const kinds: DeviceActionKind[] = ['read_file', 'write_file', 'list_files'];

/** Cloud-side endpoint capability service. Only the scheduler may decide a Task's next step. */
export class EndpointService {
  private readonly now: () => number;
  constructor(private readonly options: EndpointOptions) {
    this.now = options.now ?? Date.now;
  }

  registerDevice(input: { id: string; name?: string; capabilities: DeviceActionKind[] }): Device {
    if (
      !input.id ||
      !Array.isArray(input.capabilities) ||
      input.capabilities.some((kind) => !kinds.includes(kind))
    )
      throw new Error('Invalid device');
    const existing = this.options.store.get<Device>(DEVICES, input.id);
    const device: Device = {
      ...existing,
      ...input,
      capabilities: [...new Set(input.capabilities)],
      allowedCapabilities: [...new Set(input.capabilities)],
    };
    this.options.store.put(DEVICES, input.id, device);
    return device;
  }

  getDevice(id: string): Device | undefined {
    return this.options.store.get<Device>(DEVICES, id);
  }
  listDevices(): Device[] {
    return this.options.store.list<Device>(DEVICES);
  }
  getAction(id: string): DeviceAction | undefined {
    return this.options.store.get<DeviceAction>(ACTIONS, id);
  }
  listActions(): DeviceAction[] {
    return this.options.store.list<DeviceAction>(ACTIONS);
  }
  isOnline(id: string): boolean {
    const device = this.getDevice(id);
    return (
      device?.lastSeenAt !== undefined &&
      this.now() - device.lastSeenAt <= (this.options.offlineAfterMs ?? 15_000)
    );
  }

  heartbeat(
    id: string,
    input: { bootId: string; capabilities?: DeviceActionKind[]; receipts?: DeviceReceipt[] },
  ): Device {
    const device = this.requireDevice(id);
    if (!input.bootId || input.bootId.length > 500) throw new Error('Invalid device boot id');
    if (input.capabilities?.some((kind) => !kinds.includes(kind)))
      throw new Error('Invalid device capabilities');
    const wasOnline = this.isOnline(id);
    if (device.bootId && device.bootId !== input.bootId)
      this.markUncertain(id, 'Device process restarted before completion was confirmed');
    const allowed = device.allowedCapabilities ?? device.capabilities;
    const next: Device = {
      ...device,
      bootId: input.bootId,
      lastSeenAt: this.now(),
      capabilities: (input.capabilities ?? device.capabilities).filter((kind) => allowed.includes(kind)),
    };
    this.options.store.put(DEVICES, id, next);
    for (const receipt of input.receipts ?? []) this.ack(id, receipt);
    if (!wasOnline || device.bootId !== input.bootId) this.options.onOnline?.(next);
    return next;
  }

  enqueue(input: {
    deviceId: string;
    taskId: string;
    runId: string;
    kind: DeviceActionKind;
    args: Record<string, unknown>;
    grant?: ActionGrant;
    id?: string;
  }): DeviceAction {
    const device = this.requireDevice(input.deviceId);
    if (!device.capabilities.includes(input.kind))
      throw new Error('Device does not support requested action');
    if (
      !input.taskId ||
      !input.runId ||
      !input.args ||
      typeof input.args !== 'object' ||
      Array.isArray(input.args)
    )
      throw new Error('Invalid action');
    if (input.grant?.expiresAt !== undefined && input.grant.expiresAt <= this.now())
      throw new Error('Action authorization expired');
    const id = input.id ?? randomUUID();
    return this.options.store.transaction(() => {
      const previous = this.getAction(id);
      if (previous) {
        if (
          previous.deviceId !== input.deviceId ||
          previous.taskId !== input.taskId ||
          previous.runId !== input.runId ||
          previous.kind !== input.kind ||
          JSON.stringify(previous.args) !== JSON.stringify(input.args) ||
          JSON.stringify(previous.grant) !== JSON.stringify(input.grant)
        )
          throw new Error('Action id reused with different parameters');
        return previous;
      }
      const action: DeviceAction = { ...input, id, state: 'queued', createdAt: this.now() };
      this.options.store.put(ACTIONS, id, action);
      return action;
    });
  }

  poll(deviceId: string, limit = 8): DeviceAction[] {
    const device = this.requireDevice(deviceId);
    if (!this.isOnline(deviceId)) return [];
    const results: DeviceAction[] = [];
    this.options.store.transaction(() => {
      for (const action of this.listActions()
        .filter((entry) => entry.deviceId === deviceId && entry.state === 'queued')
        .slice(0, Math.max(0, Math.min(limit, 32)))) {
        if (action.grant?.expiresAt !== undefined && action.grant.expiresAt <= this.now()) {
          this.finish(action, {
            actionId: action.id,
            status: 'failed',
            error: 'Action authorization expired before delivery',
          });
          continue;
        }
        if (!device.capabilities.includes(action.kind)) continue;
        const next: DeviceAction = {
          ...action,
          state: 'delivered',
          deliveredAt: this.now(),
          ...(device.bootId ? { deliveryBootId: device.bootId } : {}),
        };
        this.options.store.put(ACTIONS, next.id, next);
        results.push(next);
      }
    });
    return results;
  }

  ack(deviceId: string, receipt: DeviceReceipt): DeviceAction {
    this.requireDevice(deviceId);
    if (!receipt || !['succeeded', 'failed', 'uncertain'].includes(receipt.status))
      throw new Error('Invalid device receipt');
    const action = this.getAction(receipt.actionId);
    if (!action || action.deviceId !== deviceId) throw new Error('Unknown action for this device');
    if (action.state === 'queued' || action.state === 'cancelled')
      throw new Error('Action has not been delivered or was cancelled before delivery');
    if (receipt.bootId && action.deliveryBootId && receipt.bootId !== action.deliveryBootId)
      throw new Error('Receipt belongs to another device process');
    if (action.state === 'succeeded' || action.state === 'failed') {
      if (action.state !== receipt.status || JSON.stringify(action.result) !== JSON.stringify(receipt.result))
        throw new Error('Conflicting terminal action receipt');
      return action;
    }
    return this.finish(action, receipt);
  }

  /** Host restart or a lost connection makes in-flight execution uncertain, never queued. */
  recover(): void {
    for (const device of this.listDevices())
      this.markUncertain(device.id, 'Host restarted before completion was confirmed');
  }

  markUncertain(deviceId: string, reason: string): void {
    for (const action of this.listActions().filter(
      (entry) => entry.deviceId === deviceId && entry.state === 'delivered',
    )) {
      this.options.store.put<DeviceAction>(ACTIONS, action.id, {
        ...action,
        state: 'uncertain',
        error: reason,
      });
    }
  }

  /** Cancels only undispatched work. A delivered action is an execution fact, not stoppable by fiat. */
  cancelQueued(taskId: string, runId?: string): number {
    let cancelled = 0;
    this.options.store.transaction(() => {
      for (const action of this.listActions().filter(
        (entry) => entry.taskId === taskId && (!runId || entry.runId === runId) && entry.state === 'queued',
      )) {
        this.options.store.put<DeviceAction>(ACTIONS, action.id, {
          ...action,
          state: 'cancelled',
          completedAt: this.now(),
          error: 'Cancelled by scheduler before delivery',
        });
        cancelled++;
      }
    });
    return cancelled;
  }

  /** Explicit D decision. A new id preserves old receipts and the uncertain execution fact. */
  retryUncertain(id: string, newId: string = randomUUID()): DeviceAction {
    const action = this.getAction(id);
    if (!action || action.state !== 'uncertain')
      throw new Error('Only an uncertain action can be explicitly retried');
    return this.enqueue({
      id: newId,
      deviceId: action.deviceId,
      taskId: action.taskId,
      runId: action.runId,
      kind: action.kind,
      args: action.args,
      ...(action.grant ? { grant: action.grant } : {}),
    });
  }

  private requireDevice(id: string): Device {
    const device = this.getDevice(id);
    if (!device) throw new Error('Unknown device');
    return device;
  }
  private finish(action: DeviceAction, receipt: DeviceReceipt): DeviceAction {
    const next: DeviceAction = {
      ...action,
      state: receipt.status,
      completedAt: this.now(),
      ...(receipt.result !== undefined ? { result: receipt.result } : {}),
      ...(receipt.error ? { error: receipt.error.slice(0, 2_000) } : {}),
    };
    this.options.store.put(ACTIONS, action.id, next);
    this.options.onResult?.(next);
    return next;
  }
}
