import { randomUUID } from 'node:crypto';
import type { ExtensionUIContext, ExtensionUIDialogOptions } from '@earendil-works/pi-coding-agent';
import type { NativeUiRequest, WorkerStart } from './types.js';

export class UnsupportedPiUiError extends Error {
  readonly code = 'PI_HEADLESS_UI_UNSUPPORTED';
}

/** Standard dialogs have Router semantics; terminal-rendered components remain terminal-only. */
export function createRouterUiContext(base: ExtensionUIContext, worker: WorkerStart): ExtensionUIContext {
  const unsupported = (name: string): never => {
    throw new UnsupportedPiUiError(
      `Pi extension requested terminal-only UI ${name}; use Router dialogs in this Worker`,
    );
  };
  const ask = async (input: Omit<NativeUiRequest, 'id'>, options?: ExtensionUIDialogOptions) => {
    let signal = options?.signal;
    if (options?.timeout) {
      const timeout = AbortSignal.timeout(options.timeout);
      signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    }
    const dismissed = input.kind === 'confirm' ? false : undefined;
    if (signal?.aborted) return dismissed;
    if (!worker.requestUi)
      throw new UnsupportedPiUiError(`Pi ${input.kind} requires a Router UI bridge: ${input.title}`);
    try {
      const answer = await worker.requestUi({ ...input, id: randomUUID() }, signal);
      return signal?.aborted ? dismissed : answer;
    } catch (error) {
      if (signal?.aborted) return dismissed;
      throw error;
    }
  };
  const handlers: Partial<ExtensionUIContext> = {
    confirm: async (title, message, opts) => {
      const answer = await ask({ kind: 'confirm', title, message }, opts);
      if (typeof answer !== 'boolean') throw new Error('Router confirmation did not return a boolean');
      return answer;
    },
    input: async (title, placeholder, opts) => {
      const answer = await ask({ kind: 'input', title, ...(placeholder ? { placeholder } : {}) }, opts);
      if (answer !== undefined && typeof answer !== 'string')
        throw new Error('Router input did not return text');
      return answer;
    },
    select: async (title, options, opts) => {
      const answer = await ask({ kind: 'select', title, options }, opts);
      if (answer !== undefined && (typeof answer !== 'string' || !options.includes(answer)))
        throw new Error('Router selection is not one of the offered choices');
      return answer;
    },
    editor: async (title, prefill) => {
      const answer = await ask({ kind: 'editor', title, ...(prefill ? { prefill } : {}) });
      if (answer !== undefined && typeof answer !== 'string')
        throw new Error('Router editor did not return text');
      return answer;
    },
    notify: (text, type) => worker.onEvent?.({ type: type === 'error' ? 'error' : 'status', text }),
    setStatus: (key, text) => worker.onEvent?.({ type: 'status', text: `${key}: ${text ?? ''}` }),
    setWorkingMessage: (text) =>
      worker.onEvent?.({ type: 'status', text: text ?? 'Pi working status cleared' }),
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: (_key, content) => {
      if (Array.isArray(content)) worker.onEvent?.({ type: 'status', text: content.join('\n') });
      else if (content !== undefined) unsupported('setWidget component');
    },
    setTitle: (text) => worker.onEvent?.({ type: 'status', text }),
    custom: async () => unsupported('custom'),
    onTerminalInput: () => unsupported('onTerminalInput'),
    setFooter: () => unsupported('setFooter'),
    setHeader: () => unsupported('setHeader'),
    setEditorComponent: () => unsupported('setEditorComponent'),
    addAutocompleteProvider: () => unsupported('addAutocompleteProvider'),
    pasteToEditor: () => unsupported('pasteToEditor'),
    setEditorText: () => unsupported('setEditorText'),
    getEditorText: () => unsupported('getEditorText'),
  };
  return new Proxy(base, {
    get(target, key) {
      if (key in handlers) return Reflect.get(handlers, key);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
