import { expect, it } from 'vitest';
import { workerActivity } from '../../src/runtime/adapters/execution/worker-activity.js';

it('shows only the actual report acknowledgement and never leaks MCP metadata as the result', () => {
  const output = {
    content: [{ type: 'text', text: '{"recorded":true,"internal":"private"}' }],
    structuredContent: { 'x-agent/replyId': 'internal-id' },
  };
  const end = { type: 'tool_end' as const, toolName: 'mcp__x_agent__report', output };
  expect(workerActivity(end, 1).text).toBe('{"recorded":true}');
  expect(workerActivity({ ...end, isError: true }, 2).text).toBeUndefined();
  expect(
    workerActivity({ ...end, output: { structuredContent: output.structuredContent } }, 3).text,
  ).toBeUndefined();
  expect(workerActivity({ ...end, toolName: 'mcp__unrelated__report' }, 4).text).toBeUndefined();
});

it('projects visible native tool fields without credentials, private blocks or arbitrary MCP return values', () => {
  const result = workerActivity(
    {
      type: 'tool_end',
      toolName: 'bash',
      toolCallId: 'shell-1',
      output: {
        content: [
          { type: 'thinking', text: 'private chain' },
          { type: 'text', text: 'API_KEY=very-secret\ncompleted' },
        ],
        structuredContent: { token: 'never-visible' },
      },
    },
    1,
  );
  expect(result).toMatchObject({
    type: 'tool_end',
    toolCallId: 'shell-1',
    text: 'API_KEY=[redacted]\ncompleted',
  });
  expect(
    workerActivity(
      { type: 'tool_end', toolName: 'mcp__x_agent__request_memory', output: 'private memory' },
      2,
    ).text,
  ).toBeUndefined();
  expect(
    workerActivity(
      { type: 'tool_start', toolName: 'bash', input: { command: 'dir', env: { TOKEN: 'secret' } } },
      3,
    ).text,
  ).toBe('dir');
  expect(workerActivity({ type: 'tool_end', toolName: 'bash', output: 'a'.repeat(20000) }, 4).text).toMatch(
    /已截断/,
  );
});
