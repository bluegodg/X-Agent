import { createHash, randomUUID } from 'node:crypto';
import type {
  HarnessAdapter,
  NativeInputReceipt,
  NativeToolCall,
  WorkerHandle,
  WorkerStart,
  WorkerTool,
} from '../../../adapters/harness/types.js';
import type {
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerWorkControl,
  WorkerWorkRecord,
} from '../../../kernel/execution/contracts.js';
import { PiManagedWork, type PiChildContext } from './pi-managed-work.js';
import { PiWorkRegistry, piWorkTerminal, type PiWorkRecord } from './pi-work-registry.js';
import type { NativeGatewayProfile, NativeWorkContext } from './native-worker-port.js';

interface PiWorkAssignmentContext extends NativeWorkContext {
  createChild?(context: PiChildContext): Promise<WorkerHandle>;
}

/** Pi owns its managed work and publishes observed facts to the execution service. */
export class PiWorkController {
  readonly registry: PiWorkRegistry;
  readonly manager: PiManagedWork;
  private readonly contexts = new Map<string, PiWorkAssignmentContext>();
  private readonly readMessages = new Set<string>();
  private readonly preparedSessions = new Set<string>();
  constructor(private readonly options: { nodeId: string; dataDir: string; bridge: WorkerBridge }) {
    this.registry = new PiWorkRegistry(options.dataDir, options.nodeId);
    this.manager = new PiManagedWork(this.registry, {
      createChild: (context) => {
        const parent = this.contexts.get(context.owner.assignmentId);
        if (!parent?.createChild)
          throw Object.assign(new Error('Parent execution context is unavailable'), { code: 'NOT_STARTED' });
        return parent.createChild(context);
      },
      onWake: async (record, input) => {
        if (record.parentId) {
          const answer = (await this.manager.input(record.parentId, input)) as Partial<NativeInputReceipt>;
          return {
            stage: answer.stage === 'read' || answer.stage === 'covered' ? 'read' : 'queued',
            nativeMessageId: answer.nativeMessageId,
            inputId: input.id,
            generation: record.resultWake?.generation ?? 0,
          };
        }
        const target = [...this.contexts.values()]
          .reverse()
          .find(
            (context) =>
              context.spec.taskId === record.taskId &&
              context.isLive() &&
              context.handle()?.deliverInput &&
              (record.assignmentId === context.spec.assignmentId ||
                context.spec.recovery?.work?.some((work) => work.id === record.id)),
          );
        if (!target) return;
        const answer = await target.handle()!.deliverInput!(input);
        return {
          stage: answer.stage === 'read' || answer.stage === 'covered' ? 'read' : 'queued',
          nativeMessageId: answer.nativeMessageId,
          inputId: input.id,
          generation: record.resultWake?.generation ?? 0,
        };
      },
      onChange: async (record) => {
        const context = this.contexts.get(record.assignmentId);
        await context?.changed();
        if (context) void this.publishObservation(context.spec, record);
        if (
          record.resultWake?.stage === 'queued' &&
          record.resultWake.nativeMessageId &&
          this.readMessages.has(record.resultWake.nativeMessageId)
        )
          await this.manager.markWakeRead(record.deliveryId);
      },
    });
  }
  private async publishObservation(spec: AssignmentExecutionSpec, record: PiWorkRecord): Promise<void> {
    // observe() also supplies the durable registry state. The Host merges it by owner and timestamp.
    // Local work and result delivery can continue while this optional notification is in flight.
    try {
      await this.options.bridge.recordWork?.(spec, this.portable(record));
    } catch {
      // A subsequent observation reconciles this work directly from the local registry.
    }
  }
  register(context: NativeWorkContext): void {
    this.contexts.set(context.spec.assignmentId, { ...context });
  }
  nativeWorkHooks(spec: AssignmentExecutionSpec, onInteraction: (error: unknown) => void) {
    return {
      requestMemoryForRecipient: async (query: string, purpose: string, workId: string) => {
        try {
          await this.options.bridge.recordWork?.(spec, await this.get(workId));
          return await this.options.bridge.requestMemory(spec, query, purpose, workId);
        } catch (error) {
          onInteraction(error);
          throw error;
        }
      },
    };
  }
  /** Bind the optional Pi extension to this native parent before it can call spawn_subagent. */
  bindParentSession(
    input: WorkerStart,
    limits: NativeGatewayProfile['managedWork'],
    childHarness: (modelProfileId?: string) => Pick<HarnessAdapter, 'start'>,
  ): WorkerStart {
    if (!input.managedWorkTools?.some((tool) => tool.name === 'spawn_subagent')) return input;
    const parent = this.contexts.get(input.assignmentId);
    if (!parent) throw new Error('Missing parent execution context for Pi managed work');
    const { spec } = parent;
    // A prompt sent to a later child can include material recalled by the parent or an earlier child.
    let contextMayContainMemory = !!(
      spec.memory.length ||
      spec.recovery?.memory.length ||
      (spec.session && spec.sessionHasMemory !== false)
    );
    const noteMemory = <Result>(answer: Result): Result => {
      if (Array.isArray(answer) && answer.length) contextMayContainMemory = true;
      return answer;
    };
    parent.createChild = async (context) => {
      let startInvoked = false;
      try {
        await parent.authorize();
        const workId = context.workId;
        const childRunning = async () => {
          const work = await this.get(workId);
          if (work.state !== 'active') throw new Error('Managed subagent is no longer active');
          if (work.attachment === 'attached' && parent.handle() && !parent.isLive())
            throw new Error('Parent Assignment is paused or stopping');
        };
        const childActive = async () => {
          await parent.authorize();
          await childRunning();
        };
        const recall = async (query: string, purpose: string) => {
          await childActive();
          if (!input.requestMemoryForRecipient)
            throw new Error('Missing Pi subagent memory recipient binding');
          const answer = noteMemory(await input.requestMemoryForRecipient(query, purpose, workId));
          await childActive();
          return answer;
        };
        const memory = contextMayContainMemory
          ? await recall(context.prompt, `Prepare managed subagent ${workId}`)
          : [];
        await childActive();
        const prefix = <Call extends NativeToolCall>(call: Call): Call => ({
          ...call,
          toolCallId: `${workId}:${call.toolCallId}`,
          parentToolCallId: call.parentToolCallId ? `${workId}:${call.parentToolCallId}` : workId,
        });
        const harness = childHarness(context.modelProfileId);
        const { afterToolCall, requestUi } = input;
        startInvoked = true;
        return await harness.start({
          taskId: `${spec.taskId}:subagent:${workId}`,
          assignmentId: spec.assignmentId,
          cwd: parent.cwd,
          prompt: context.prompt,
          systemPrompt: `You are a managed subagent of X-Agent Task ${spec.taskId}. Work only on your assigned part within the parent authorization. Report your actual result to the parent. Long-term memory is provided and managed by the Router. Do not claim the business Task is complete.${Array.isArray(memory) && memory.length ? ' Authorized context: ' + JSON.stringify(memory) : ''}`,
          tools: input.tools
            ?.filter((tool) => !['report', 'input_handback'].includes(tool.name))
            .map((tool) => ({
              ...tool,
              execute: async (...args) => {
                await childActive();
                return tool.execute(...args);
              },
            })),
          managedWorkTools: this.tools(spec, workId, limits),
          beforeToolCall: async (call) => {
            await childActive();
            await input.beforeToolCall?.(prefix(call));
          },
          afterToolCall: afterToolCall && ((call) => afterToolCall(prefix(call))),
          beforeModelRequest: async () => {
            await childRunning();
            // The child uses the Assignment's current permissions and owns its own execution outcome.
            await this.options.bridge.beforeModelRequest?.(spec);
            await childRunning();
          },
          requestMemory: recall,
          requestUi:
            requestUi &&
            (async (request) => {
              await childActive();
              return requestUi({ ...request, id: `${workId}:${request.id}` });
            }),
          onInputReceipt: (receipt) => this.noteInput(receipt, spec.assignmentId),
          whenIdle: (signal) => this.whenIdle(spec, signal, workId),
        });
      } catch (error) {
        if (startInvoked) throw error;
        throw Object.assign(
          new Error(error instanceof Error ? error.message : String(error), { cause: error }),
          {
            code: 'NOT_STARTED',
          },
        );
      }
    };
    const recall = input.requestMemory;
    return recall
      ? { ...input, requestMemory: async (query, purpose) => noteMemory(await recall(query, purpose)) }
      : input;
  }
  portable(record: PiWorkRecord): WorkerWorkRecord {
    const context = this.contexts.get(record.assignmentId);
    const session =
      context?.session() ??
      (record.sessionRef
        ? {
            kind: 'native' as const,
            harness: 'pi',
            nodeId: record.nodeId,
            opaqueRef: record.sessionRef,
            contextGeneration: record.sessionGeneration ?? 1,
          }
        : undefined);
    return {
      id: record.id,
      taskId: record.taskId,
      assignmentId: record.assignmentId,
      epoch: record.epoch,
      workerId: record.workerId,
      ...(session ? { session } : {}),
      kind: record.kind,
      state: record.state,
      attachment: record.attachment,
      ownerId: record.sessionRef ?? record.assignmentId,
      parentId: record.parentId,
      ref: record.ref,
      label: record.label,
      deliveryId: record.deliveryId,
      updatedAt: record.updatedAt,
      ...(record.settledAt ? { settledAt: record.settledAt } : {}),
      ...(record.result
        ? { result: { text: record.result.text?.slice(-64_000), error: record.result.error?.slice(0, 4000) } }
        : {}),
      ...(record.resultWake
        ? {
            resultWake: {
              stage: record.resultWake.stage,
              inputId: record.resultWake.inputId,
              nativeMessageId: record.resultWake.nativeMessageId,
              generation: record.resultWake.generation,
            },
          }
        : {}),
    };
  }
  async observations(assignmentId: string): Promise<WorkerWorkRecord[]> {
    return (await this.registry.list())
      .filter((work) => work.assignmentId === assignmentId)
      .map((work) => this.portable(work));
  }
  async get(id: string): Promise<WorkerWorkRecord> {
    return this.portable(await this.registry.get(id));
  }
  async noteInput(receipt: NativeInputReceipt, receivingAssignmentId = receipt.assignmentId): Promise<void> {
    if (receipt.stage === 'queued' || !receipt.inputId.startsWith('work-result:')) return;
    const record = (await this.registry.list()).find((work) => work.deliveryId === receipt.inputId);
    const context = this.contexts.get(receivingAssignmentId);
    if (
      !record ||
      !piWorkTerminal(record.state) ||
      !record.resultWake ||
      !context ||
      !receipt.nativeEntryId ||
      receipt.taskId !== record.taskId ||
      context.spec.taskId !== record.taskId ||
      (record.workerId && context.spec.workerId !== record.workerId)
    )
      return;
    const inherited = (candidate: PiWorkAssignmentContext) =>
      candidate.spec.recovery?.work?.find(
        (work) =>
          work.id === record.id &&
          work.taskId === record.taskId &&
          work.assignmentId === record.assignmentId &&
          work.assignmentId === record.assignmentId &&
          work.epoch === record.epoch &&
          work.deliveryId === record.deliveryId &&
          work.resultWake &&
          ['pending', 'queued'].includes(work.resultWake.stage),
      );
    const recovery = inherited(context);
    if (context.spec.assignmentId === record.assignmentId) {
      if (context.spec.assignmentId !== record.assignmentId || context.spec.epoch !== record.epoch) return;
    } else if (!recovery) return;
    // Old receiving attempts cannot claim a newer recovery's unbound queue generation.
    if (
      [...this.contexts.values()].some(
        (other) =>
          other.spec.taskId === record.taskId &&
          other.spec.epoch > context.spec.epoch &&
          inherited(other) &&
          other.handle()?.sessionRef &&
          other.handle()!.sessionRef !== receipt.sessionRef,
      )
    )
      return;
    const parent = record.parentId ? await this.registry.get(record.parentId) : undefined;
    const sessionRef =
      context.spec.assignmentId === record.assignmentId && parent ? parent.ref : context.handle()?.sessionRef;
    if (sessionRef && sessionRef !== receipt.sessionRef) return;
    // The native codec already validated early history callbacks, which may precede handle binding.
    const previous = recovery?.resultWake ?? record.resultWake;
    const changedSession =
      !!recovery &&
      (previous.nativeMessageId
        ? previous.nativeMessageId !== receipt.nativeMessageId
        : recovery.session
          ? recovery.session.opaqueRef !== receipt.sessionRef
          : false);
    if (!changedSession && previous.nativeMessageId && previous.nativeMessageId !== receipt.nativeMessageId)
      return;
    const generation = (previous.generation ?? 0) + (changedSession ? 1 : 0);
    if (
      generation < (record.resultWake.generation ?? 0) ||
      (generation === (record.resultWake.generation ?? 0) &&
        record.resultWake.nativeMessageId &&
        record.resultWake.nativeMessageId !== receipt.nativeMessageId)
    )
      return;
    if (
      record.resultWake.stage === 'read' &&
      record.resultWake.nativeMessageId === receipt.nativeMessageId &&
      generation === (record.resultWake.generation ?? 0)
    )
      return;
    const consumed = await this.registry.acknowledgeWake(record.id, {
      stage: 'read',
      inputId: record.deliveryId,
      nativeMessageId: receipt.nativeMessageId,
      generation,
      reason: 'The receiving native Session recorded the actual result input in its history',
    });
    this.readMessages.add(receipt.nativeMessageId);
    await context.changed();
    void this.publishObservation(context.spec, consumed);
  }
  async whenIdle(spec: AssignmentExecutionSpec, signal: AbortSignal, parentId?: string): Promise<boolean> {
    const context = this.contexts.get(spec.assignmentId);
    const sessionRef = context?.handle()?.sessionRef;
    // A new Session cannot drain another Session's durable inbox. Requeue only unread
    // results; the registry retains the old delivery generation and native proof.
    if (!parentId && sessionRef && !this.preparedSessions.has(sessionRef)) {
      this.preparedSessions.add(sessionRef);
      for (const record of await this.registry.list(spec.taskId))
        if (
          !record.parentId &&
          record.resultWake?.stage === 'queued' &&
          record.sessionRef !== sessionRef &&
          !context
            ?.handle()
            ?.inputReceipts?.()
            .some((receipt) => receipt.inputId === record.deliveryId && receipt.sessionRef === sessionRef)
        )
          await this.manager.retryWake(
            record.id,
            `Parent reconstructed in a different native Session: ${sessionRef}`,
          );
    }
    while (!signal.aborted) {
      const iteration = new AbortController();
      const abort = () => iteration.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const changed = this.manager.waitForChange(spec.taskId, iteration.signal);
      try {
        await this.manager.flushWakeups(spec.taskId);
        const records = (await this.registry.list(spec.taskId)).filter(
          (work) =>
            work.parentId === parentId &&
            work.attachment === 'attached' &&
            (work.assignmentId === spec.assignmentId ||
              spec.recovery?.work?.some((prior) => prior.id === work.id)),
        );
        const unknown = records.filter((work) => work.state === 'unknown');
        if (unknown.length) {
          context?.unknown(
            `Reconcile these managed work outcomes before resuming: ${unknown.map((work) => `${work.kind} ${work.id}`).join(', ')}`,
          );
          return false;
        }
        if (records.some((work) => work.resultWake?.stage === 'queued')) return true;
        if (!records.some((work) => !piWorkTerminal(work.state) || work.resultWake?.stage === 'pending'))
          return false;
        await changed;
      } finally {
        signal.removeEventListener('abort', abort);
        iteration.abort();
      }
    }
    return false;
  }
  async unsettled(assignmentId: string): Promise<boolean> {
    return (await this.observations(assignmentId)).some((work) => !piWorkTerminal(work.state));
  }
  async awaitingResult(spec: AssignmentExecutionSpec, parentId?: string): Promise<boolean> {
    return (await this.registry.list(spec.taskId)).some(
      (work) =>
        work.parentId === parentId &&
        (work.assignmentId === spec.assignmentId ||
          spec.recovery?.work?.some((prior) => prior.id === work.id)) &&
        work.attachment === 'attached' &&
        (!piWorkTerminal(work.state) ||
          (!!work.resultWake && ['pending', 'queued'].includes(work.resultWake.stage))),
    );
  }
  async stopAssignment(assignmentId: string): Promise<boolean> {
    const stopped = await this.manager.stopAssignment(assignmentId);
    for (const work of (await this.registry.list()).filter((work) => work.assignmentId === assignmentId))
      if (
        piWorkTerminal(work.state) &&
        work.resultWake &&
        !['read', 'withdrawn'].includes(work.resultWake.stage)
      )
        await this.registry.acknowledgeWake(work.id, {
          stage: 'withdrawn',
          reason: 'The original Assignment was explicitly stopped',
        });
    return stopped && !(await this.unsettled(assignmentId));
  }
  async control(spec: AssignmentExecutionSpec, control: WorkerWorkControl): Promise<WorkerWorkRecord> {
    const work = await this.registry.get(control.workId);
    if (work.taskId !== spec.taskId || work.assignmentId !== spec.assignmentId || work.epoch !== spec.epoch)
      throw new Error('Managed work control belongs to another execution');
    if (control.action === 'stop') await this.manager.stop(work.id);
    else if (control.action === 'input') {
      if (!control.input?.text.trim()) throw new Error('Subagent input is empty');
      await this.manager.input(work.id, control.input);
    } else if (control.action === 'handoff')
      await this.manager.handoff(work.id, control.summary ?? 'Owner explicitly handed off this work');
    else if (control.action === 'reattach') await this.manager.reattach(work.id);
    else {
      if (!control.disposition || !control.summary?.trim())
        throw new Error('Unknown work requires a checked disposition and summary');
      await this.manager.reconcile(work.id, control.disposition, control.summary);
    }
    return this.portable(await this.registry.get(work.id));
  }
  tools(
    spec: AssignmentExecutionSpec,
    parentId?: string,
    limits?: NativeGatewayProfile['managedWork'],
  ): WorkerTool[] {
    if (limits?.jobs === false && limits.subagents === false) return [];
    const context = this.contexts.get(spec.assignmentId)!;
    const owner = () => ({
      taskId: spec.taskId,
      assignmentId: spec.assignmentId,
      epoch: spec.epoch,
      workerId: spec.workerId,
      sessionRef: context.session()?.opaqueRef,
      sessionGeneration: context.session()?.contextGeneration,
    });
    const authorized = async () => {
      await context.authorize();
      if (parentId && (await this.registry.get(parentId)).state !== 'active')
        throw new Error('Managed subagent is no longer active');
      if (spec.authorization.nativeAgent?.trust !== 'trusted-native')
        throw new Error('Managed native work requires the task native Agent grant');
    };
    const schema = (properties: Record<string, unknown>, required: string[]) => ({
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    });
    const string = { type: 'string' };
    // Native tool call IDs belong to their Pi Session. Two siblings may use the same ID.
    const invocationId = (call?: { toolCallId: string }) =>
      call
        ? createHash('sha256')
            .update(JSON.stringify([spec.assignmentId, parentId ?? null, call.toolCallId]))
            .digest('hex')
        : randomUUID();
    const own = async (id: string) => {
      const work = await this.registry.get(id);
      if (work.taskId !== spec.taskId || work.assignmentId !== spec.assignmentId)
        throw new Error('Managed work belongs to another execution');
      if (parentId && work.parentId !== parentId)
        throw new Error('A subagent may only control its own direct children');
      return work;
    };
    const present = async (work: PiWorkRecord) => {
      if (
        piWorkTerminal(work.state) &&
        work.result &&
        work.resultWake &&
        ['pending', 'queued'].includes(work.resultWake.stage)
      ) {
        work = await this.registry.acknowledgeWake(work.id, {
          stage: 'read',
          reason: 'Actual result returned by a native work tool',
        });
        await context.changed();
        void this.publishObservation(spec, work);
      }
      return this.portable(work);
    };
    const tools: WorkerTool[] = [
      {
        name: 'run_job',
        description:
          'Execute a shell command as owned work on this execution node. After 5 seconds it becomes a background job; its actual result wakes this Agent. Use this for builds and other long commands.',
        schema: schema(
          {
            command: string,
            background: { type: 'boolean' },
            timeoutMs: { type: 'number', minimum: 1 },
            label: string,
          },
          ['command'],
        ),
        execute: async (input, _signal, call) => {
          await authorized();
          return this.manager.runProcess(owner(), {
            id: invocationId(call),
            command: String(input.command),
            cwd: context.cwd,
            parentId,
            background: input.background === true,
            foregroundMs: 5000,
            timeoutMs: typeof input.timeoutMs === 'number' ? input.timeoutMs : 30 * 60_000,
            label: typeof input.label === 'string' ? input.label : undefined,
          });
        },
      },
      {
        name: 'spawn_subagent',
        description:
          'Start a managed Pi subagent with its own native Session under this Task and authorization. Its result wakes the parent; this does not create a new business Task.',
        schema: schema({ prompt: string, label: string }, ['prompt']),
        execute: async (input, _signal, call) => {
          await authorized();
          const all = await this.registry.list(spec.taskId);
          if (all.filter((work) => work.kind === 'subagent' && !piWorkTerminal(work.state)).length >= 4)
            throw new Error('This Task already has four active managed subagents');
          if (parentId && (await this.registry.get(parentId)).parentId)
            throw new Error('Managed subagent nesting is limited to two levels');
          return this.manager.startAgent(owner(), {
            id: invocationId(call),
            prompt: String(input.prompt),
            cwd: context.cwd,
            parentId,
            label: typeof input.label === 'string' ? input.label : undefined,
            timeoutMs: 30 * 60_000,
          });
        },
      },
      {
        name: 'read_work',
        description:
          'List managed jobs and subagents of this Task with their delivery state, or specify workId to read one owned record and its captured output.',
        schema: schema({ workId: string }, []),
        execute: async (input) => {
          await authorized();
          if (input.workId !== undefined) return present(await own(String(input.workId)));
          return Promise.all(
            (await this.registry.list(spec.taskId))
              .filter(
                (work) =>
                  !parentId || (work.assignmentId === spec.assignmentId && work.parentId === parentId),
              )
              .map((work) =>
                work.assignmentId === spec.assignmentId && work.parentId === parentId
                  ? present(work)
                  : this.portable(work),
              ),
          );
        },
      },
      {
        name: 'send_subagent_input',
        description: 'Deliver a stable, deduplicated input to a running managed subagent.',
        schema: schema({ workId: string, text: string }, ['workId', 'text']),
        execute: async (input, _signal, call) => {
          await authorized();
          await own(String(input.workId));
          return this.manager.input(String(input.workId), {
            id: `subagent-input:${invocationId(call)}`,
            text: String(input.text),
          });
        },
      },
      {
        name: 'stop_work',
        description: 'Request a managed job/subagent stop and wait for its actual local confirmation.',
        schema: schema({ workId: string }, ['workId']),
        execute: async (input) => {
          await authorized();
          await own(String(input.workId));
          return this.portable(await this.manager.stop(String(input.workId)));
        },
      },
    ];
    return tools.filter((tool) => {
      if (tool.name === 'run_job') return limits?.jobs !== false;
      if (tool.name === 'spawn_subagent' || tool.name === 'send_subagent_input')
        return limits?.subagents !== false;
      return true;
    });
  }
  close(): Promise<void> {
    return this.manager.close();
  }
}
