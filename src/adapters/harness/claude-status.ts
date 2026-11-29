import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { WorkerSessionStatus } from './types.js';

type AccountWindow = NonNullable<WorkerSessionStatus['rateLimits']>['windows'][number];
const accountWindows = new Map([['five_hour', 300], ['seven_day', 10080]]);

/** Reduces only main-session SDK frames. Session-wide billing totals include sidechains. */
export function observeClaudeStatus() {
  let model: string | undefined;
  let usedTokens: number | undefined;
  let windowTokens: number | undefined;
  const windows = new Map<number, AccountWindow>();

  return (message: SDKMessage): WorkerSessionStatus | undefined => {
    if ('agent_id' in message && message.agent_id) return;
    if (message.type === 'system' && message.subtype === 'init') {
      const modelChanged = model !== undefined && model !== message.model;
      if (modelChanged) {
        windowTokens = undefined;
        usedTokens = undefined;
      }
      model = message.model;
      return {
        model, reasoningEffort: message.effort === null ? 'unset' : message.effort,
        serviceTier: message.fast_mode_state && `fast_mode_${message.fast_mode_state}`,
        mcpServers: message.mcp_servers.map(({ name, status }) => ({ name, status })),
        ...(modelChanged && { context: {} }),
      };
    }
    if (message.type === 'rate_limit_event') {
      const info = message.rate_limit_info;
      const minutes = info.rateLimitType && accountWindows.get(info.rateLimitType);
      if (!minutes) return;
      const reset = info.resetsAt !== undefined ? new Date(info.resetsAt * 1000) : undefined;
      // CLI rate-limit frames carry a fraction; /usage rows use a different unit.
      windows.set(minutes, {
        windowMinutes: minutes,
        status: info.status,
        usedPercent: info.utilization !== undefined ? info.utilization * 100 : undefined,
        resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined,
      });
      return { rateLimits: { scope: 'account', windows: [...windows.values()] } };
    }
    if (message.type === 'system' && message.subtype === 'compact_boundary') {
      usedTokens = undefined;
      return { context: { windowTokens } };
    }
    if (message.type === 'assistant' && !message.error && message.message.model !== '<synthetic>') {
      const usage = message.message.usage;
      const promptTokens = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      const modelChanged = model !== message.message.model;
      if (modelChanged) {
        usedTokens = undefined;
        windowTokens = undefined;
      }
      model = message.message.model;
      // Streaming content blocks can carry a placeholder usage of zero.
      if (promptTokens <= 0) return modelChanged ? { model, context: {} } : undefined;
      usedTokens = promptTokens;
      return { model, context: { usedTokens, windowTokens, basis: 'last_request' } };
    }
    if (message.type === 'result' && model) {
      const capacity = message.modelUsage?.[model]?.contextWindow;
      if (capacity && capacity > 0) {
        windowTokens = capacity;
        return {
          context: {
            usedTokens, windowTokens,
            basis: usedTokens !== undefined ? 'last_request' : undefined,
            usedPercent: usedTokens !== undefined ? usedTokens / windowTokens * 100 : undefined,
          },
        };
      }
    }
  };
}
