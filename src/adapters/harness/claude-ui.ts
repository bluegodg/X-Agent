import type { CanUseTool, HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';
import type { WorkerStart } from './types.js';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function claudePermissions(start: WorkerStart): CanUseTool {
  return async (name, input, request) => {
    const deny = (message: string) => ({ behavior: 'deny' as const, message });
    if ((start.tools ?? []).some((tool) => name === 'mcp__x_agent__' + tool.name))
      return { behavior: 'allow', updatedInput: input };
    if (!start.requestUi) return deny('X-Agent is unavailable to answer this request.');
    if (name === 'AskUserQuestion' && (!Array.isArray(input.questions) || !input.questions.length))
      return deny('Claude supplied no questions.');
    if (name !== 'AskUserQuestion') {
      const approved = await start.requestUi({
        id: request.toolUseID,
        kind: 'confirm',
        title: request.title || 'Claude requests permission for ' + name,
        message: [request.decisionReason, request.blockedPath, JSON.stringify(input)].filter(Boolean).join('\n'),
        permission: { tool: name, input },
      }, request.signal);
      request.signal.throwIfAborted();
      return approved === true
        ? { behavior: 'allow', updatedInput: input }
        : deny('Permission was not granted.');
    }
    const answers: Record<string, string> = {};
    for (const [index, raw] of (input.questions as unknown[]).entries()) {
      request.signal.throwIfAborted();
      const question = object(raw);
      if (typeof question.question !== 'string' || !question.question || question.question in answers) {
        return deny('The original questions must have distinct, nonempty text.');
      }
      const options = Array.isArray(question.options) ? question.options.map(object) : [];
      const labels = options.map((option) => String(option.label ?? '')).filter(Boolean);
      const multi = question.multiSelect === true;
      const answer = await start.requestUi({
        id: `${request.toolUseID}:question:${index}`,
        kind: 'input',
        title: question.question,
        message: [
          typeof question.header === 'string' ? question.header : '',
          ...options.map(
            (option) => `${option.label}${option.description ? ' — ' + option.description : ''}`,
          ),
          ...(labels.length
            ? [multi ? '可选择多项，用逗号分隔；也可以输入自己的答案。' : '可填写选项名称或自己的答案。']
            : []),
        ]
          .filter(Boolean)
          .join('\n'),
      }, request.signal);
      request.signal.throwIfAborted();
      if (typeof answer !== 'string' || !answer.trim()) {
        return deny('No answer was provided.');
      }
      answers[question.question] = answer;
    }
    return { behavior: 'allow', updatedInput: { ...input, answers } };
  };
}

export function claudeHooks(
  start: WorkerStart,
  beforeTool: (tool: string) => Promise<void>,
): Options['hooks'] {
  const before: HookCallback = async (event) => {
    if (event.hook_event_name !== 'PreToolUse') return {};
    try {
      if (event.tool_name === 'Bash' && object(event.tool_input).run_in_background === true)
        throw new Error('This Claude Worker can run foreground commands only.');
      await beforeTool(event.tool_name);
      if (event.tool_name !== 'AskUserQuestion')
        await start.beforeToolCall?.({
          toolName: event.tool_name,
          input: object(event.tool_input),
          toolCallId: event.tool_use_id,
        });
      await start.onEvent?.({
        type: 'tool_start',
        nativeType: 'PreToolUse',
        toolCallId: event.tool_use_id,
        toolName: event.tool_name,
        input: object(event.tool_input),
      });
      return {};
    } catch (error) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: error instanceof Error ? error.message : 'Operation is not authorized.',
        },
      };
    }
  };
  const after: HookCallback = async (event) => {
    if (event.hook_event_name !== 'PostToolUse' && event.hook_event_name !== 'PostToolUseFailure') return {};
    const failure = event.hook_event_name === 'PostToolUseFailure';
    const value = failure ? event.error : event.tool_response;
    if (event.tool_name !== 'AskUserQuestion')
      await start.afterToolCall?.({
        toolCallId: event.tool_use_id,
        toolName: event.tool_name,
        input: object(event.tool_input),
        isError: failure,
        content: [typeof value === 'string' ? value : JSON.stringify(value ?? null)],
      });
    await start.onEvent?.({ type: 'tool_end', nativeType: event.hook_event_name,
      toolCallId: event.tool_use_id, toolName: event.tool_name, isError: failure, output: value });
    return {};
  };
  return {
    PreToolUse: [{ hooks: [before] }],
    PostToolUse: [{ hooks: [after] }],
    PostToolUseFailure: [{ hooks: [after] }],
  };
}
