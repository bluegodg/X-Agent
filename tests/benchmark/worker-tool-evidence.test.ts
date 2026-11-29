import { describe, expect, it } from 'vitest';
import { nativeReadyReports } from '../../scripts/benchmark/material-collaboration-deliveries.js';

describe('ready submitter and Host reply identity in native history', () => {
  const report = 'mcp__x_agent__report';
  const tools = [{ name: report, line: 7, id: 'model-call', arguments: { state: 'ready', text: 'hello' } }];
  const receipt = {
    toolName: report,
    toolCallId: 'model-call',
    line: 8,
    isError: false,
    details: { 'x-agent/replyId': 'committed-reply' },
  };
  it('joins each native call to the business reply returned by that same tool invocation', () => {
    expect(nativeReadyReports({ tools, toolResults: [receipt] })[0]).toMatchObject({
      id: 'model-call',
      replyId: 'committed-reply',
      toolSucceeded: true,
    });
  });
  it('does not guess an MCP reply ID from the native ID, matching text, failed calls or another server', () => {
    for (const wrong of [
      { ...receipt, details: undefined },
      { ...receipt, isError: true },
      { ...receipt, toolName: 'mcp__unrelated__report' },
      { ...receipt, toolCallId: 'another-call' },
    ]) {
      expect(nativeReadyReports({ tools, toolResults: [wrong] })[0]?.replyId).toBeUndefined();
    }
    expect(
      nativeReadyReports({ tools: [{ ...tools[0], name: 'mcp__unrelated__report' }], toolResults: [] }),
    ).toEqual([]);
  });
  it.each(['report', 'x_agent_report'])('reads historical %s replies by their original native ID', (name) => {
    const old = { ...receipt, toolName: name, details: undefined };
    expect(nativeReadyReports({ tools: [{ ...tools[0], name }], toolResults: [old] })[0]?.replyId).toBe(
      'model-call',
    );
  });
});
