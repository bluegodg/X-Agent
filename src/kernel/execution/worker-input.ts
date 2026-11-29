import type { ExecutionInput } from './contracts.js';

export const legacyRequirementsPrefix = 'The owner updated the goal or completion requirements: ';

/** Earlier Hosts serialized the task record into requirements inputs. Only project that exact Host format. */
export function sourceInputForWorker(taskId: string, input: ExecutionInput): ExecutionInput {
  const prefix = legacyRequirementsPrefix;
  const source = `requirements:${taskId}:`;
  if (
    !input.informationId?.startsWith(source) ||
    !/^[1-9]\d*$/.test(input.informationId.slice(source.length)) ||
    !input.text.startsWith(prefix)
  )
    return input;
  let saved: { goal?: unknown; criteria?: unknown; response?: unknown } | null;
  try {
    saved = JSON.parse(input.text.slice(prefix.length));
  } catch {
    return input;
  }
  if (
    !saved ||
    typeof saved.goal !== 'string' ||
    !Array.isArray(saved.criteria) ||
    (saved.response !== undefined && typeof saved.response !== 'string') ||
    prefix + JSON.stringify({ goal: saved.goal, criteria: saved.criteria, response: saved.response }) !==
      input.text
  )
    return input;
  const criteria = saved.criteria.length
    ? `The owner updated the completion criteria: ${JSON.stringify(saved.criteria)}`
    : '';
  const text = [saved.response, criteria].filter(Boolean).join('\n') || 'The owner updated the task record.';
  return { ...input, text };
}
