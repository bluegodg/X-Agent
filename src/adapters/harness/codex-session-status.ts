import { object, type RpcObject } from './codex-app-rpc.js';
import type { WorkerSessionStatus, WorkerStart } from './types.js';

function settings(value: RpcObject): WorkerSessionStatus {
  const effort = value.reasoningEffort === undefined ? value.effort : value.reasoningEffort;
  return {
    ...(typeof value.model === 'string' && { model: value.model }),
    ...(effort === null || typeof effort === 'string' ? { reasoningEffort: effort ?? 'unset' } : {}),
    ...(value.serviceTier === null || typeof value.serviceTier === 'string' ? { serviceTier: value.serviceTier ?? 'unset' } : {}),
  };
}

function rateLimits(value: RpcObject): WorkerSessionStatus['rateLimits'] {
  const windows = [value.primary, value.secondary].map(object).flatMap(window => {
    const { windowDurationMins, usedPercent, resetsAt } = window;
    if (typeof windowDurationMins !== 'number' || !Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0 ||
        typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return [];
    const reset = typeof resetsAt === 'number' ? new Date(resetsAt * 1000) : undefined;
    return [{
      windowMinutes: windowDurationMins,
      usedPercent,
      ...(reset && Number.isFinite(reset.getTime()) && { resetsAt: reset.toISOString() }),
    }];
  });
  if (windows.length) return {
    scope: 'account',
    ...(typeof value.limitId === 'string' && { limitId: value.limitId }),
    windows,
  };
}

/** This app-server process owns one Worker thread. Only publish fields exposed by its native protocol. */
export class CodexSessionStatus {
  private readonly servers = new Map<string, string>();
  private receivedRateLimits = false;

  constructor(private readonly publish: NonNullable<WorkerStart['onSessionStatus']>) {}

  async record(update: WorkerSessionStatus) {
    if (!Object.keys(update).length) return;
    try {
      await this.publish(update);
    } catch {
      // A failure to display status must not interrupt the native turn.
    }
  }

  settings(value: RpcObject) { return this.record(settings(value)); }

  accountLimits(value: unknown, initialRead = false) {
    if (initialRead && this.receivedRateLimits) return;
    const snapshot = object(value);
    // Different metered products can notify this connection. Keep the default Codex account bucket.
    if (snapshot.limitId != null && snapshot.limitId !== 'codex') return;
    const limits = rateLimits(snapshot);
    if (!limits) return;
    this.receivedRateLimits = true;
    return this.record({ rateLimits: limits });
  }

  notification(method: string, params: RpcObject, threadId: string) {
    if (params.threadId != null && params.threadId !== threadId) return;
    if (method === 'mcpServer/startupStatus/updated') {
      const { name, status } = params;
      if (typeof name !== 'string' || !name || typeof status !== 'string' ||
          !['starting', 'ready', 'failed', 'cancelled'].includes(status) || this.servers.get(name) === status) return;
      this.servers.set(name, status);
      return this.record({ mcpServers: [...this.servers].map(([name, status]) => ({ name, status })) });
    }
    if (method === 'account/rateLimits/updated') return this.accountLimits(params.rateLimits);
    if (params.threadId !== threadId) return;
    if (method === 'thread/settings/updated') return this.settings(object(params.threadSettings));
    if (method === 'thread/tokenUsage/updated') {
      const usage = object(params.tokenUsage);
      // The latest request's total is the active context. The thread's cumulative total counts previous turns too.
      const usedTokens = object(usage.last).totalTokens;
      const windowTokens = usage.modelContextWindow;
      if (typeof usedTokens !== 'number' || !Number.isSafeInteger(usedTokens) || usedTokens < 0) return;
      return this.record({ context: { usedTokens, basis: 'last_request', ...(typeof windowTokens === 'number' &&
        Number.isSafeInteger(windowTokens) && windowTokens > 0 && { windowTokens }) } });
    }
  }
}
