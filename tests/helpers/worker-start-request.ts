import { expect } from 'vitest';
import type { WorkerStartContext } from '../../src/adapters/harness/types.js';

export function testStartContext(taskId: string, title: string): WorkerStartContext {
  return {
    taskId,
    title,
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: false,
      allowLearning: false,
      allowDelegation: false,
      externalPeers: [],
    },
  };
}

type ProviderMessage = { role: string; content: string | { type: string; text?: string }[] };
type ExpectedInput = { id: string; informationId?: string; text: string; role?: 'work' | 'reference' };

/** Inspect only the user content that the native provider will show to the model. */
function userTexts(messages: ProviderMessage[]): string[] {
  return messages
    .filter((message) => message.role === 'user')
    .flatMap(({ content }) =>
      typeof content === 'string'
        ? [content]
        : content.flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])),
    );
}

export function expectWorkerInput(messages: ProviderMessage[], input: ExpectedInput) {
  const candidates = userTexts(messages).filter((text) =>
    text.includes(`"inputId":${JSON.stringify(input.id)}`),
  );
  expect(candidates, `Native presentations for ${input.id}`).toHaveLength(1);
  const structuredInput = candidates[0]!;
  const payload = JSON.parse(structuredInput);
  expect(payload).toMatchObject({
    inputId: input.id,
    text: input.text,
  });
  expect(payload).not.toHaveProperty('role');
  for (const field of ['informationId', 'parentInformationId', 'taskId', 'title', 'authorization'])
    expect(payload).not.toHaveProperty(field);
  if (input.role === 'reference') expect(payload.context).toBe(true);
  else expect(payload).not.toHaveProperty('context');
  return payload;
}

export function expectWorkerStartRequest(messages: ProviderMessage[], taskId: string, input: ExpectedInput) {
  expect(messages.filter((message) => message.role === 'user')).toHaveLength(1);
  expect(userTexts(messages).join('\n').split(input.text).length - 1).toBe(1);
  const payload = expectWorkerInput(messages, input);
  expect(payload, `Startup input for task ${taskId}`).not.toHaveProperty('goal');
}
