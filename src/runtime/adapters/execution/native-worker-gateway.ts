import { boundedUtf8, sourceExcerptSuffix } from '../../../kernel/execution/source-evidence.js';
import { workerInstructions } from './worker-instructions.js';
import { sampleWorkerSession } from '../../../kernel/execution/session-status.js';
import { workerSessionStatus } from '../../contracts/worker-session-status.js';
import { workerActivity } from './worker-activity.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type {
  NativeToolCall,
  NativeToolResult,
  WorkerHandle,
  WorkerTool,
  WorkerStartContext,
  NativeInputReceipt,
  WorkerEvent as NativeWorkerEvent,
} from '../../../adapters/harness/types.js';
import type {
  NativeGatewayProfile,
  NativeGatewayModel,
  NativeGatewayFactory,
  NativeWorkController,
} from './native-worker-port.js';
import { writeJsonAtomic } from '../atomic-json.js';
import {
  classifyNativeTool,
  hasUnknownNativeEffects,
  workerMcpToolNames,
  nativeObservations,
  nativeResultText,
  readNativeArtifact,
  stageWorkerResource,
  type ManagedNativeToolCall,
  type NativeToolIntent,
  type PublishedNativeFile,
} from './native-tool-support.js';
import { listBoundedFiles, resolveBoundedPath } from '../../../connectors/files.js';
import { fileResourceRoot, parseWorkerResource, readWorkerFile } from './worker-resources.js';
import { scopedWrite } from '../../../core/files.js';
import type {
  ControlReceipt,
  ArtifactDownload,
  ExecutionArtifact,
  ExecutionReport,
  ExecutionSource,
  ExecutionInput,
  HarnessCapabilities,
  AssignmentExecutionSpec,
  SessionLocator,
  WorkerBridge,
  WorkerEvent,
  WorkerGateway,
  WorkerIssue,
  WorkerObservation,
  WorkerPlacement,
  InputConsumptionReceipt,
  WorkerWorkControl,
} from '../../../kernel/execution/contracts.js';
import { MAX_REPORT_ARTIFACTS, retainInputForNextAssignment } from '../../../kernel/execution/contracts.js';
import { resolveInputDelivery } from '../../../kernel/shared/input-delivery.js';
import { portableWorkspacePath } from '../../../kernel/workspaces/index.js';
import { profileWorkspaceId, profileWorkspaceKey } from '../../profiles.js';

interface Snapshot {
  version: 1;
  sessionStatus?: WorkerObservation['sessionStatus'];
  workspace?: WorkerObservation['workspace'];
  workspaceFiles?: WorkerObservation['workspaceFiles'];
  activity?: WorkerObservation['activity'];
  spec: AssignmentExecutionSpec;
  state: WorkerObservation['state'];
  session?: SessionLocator;
  events: WorkerEvent[];
  report?: ExecutionReport;
  inputs: string[];
  sources?: ExecutionSource[];
  /** Bounded audit references survive even when the inline evidence snapshot is full. */
  sourceReferences?: Array<{
    id: string;
    resource: string;
    nodeId: string;
    contentHash: string;
    bytes: number;
    capturedBytes: number;
    capturedSourceId?: string;
  }>;
  resources?: Parameters<
    NonNullable<import('../../../adapters/harness/types.js').WorkerStart['onResources']>
  >[0];
  nativeEffects?: NativeToolIntent[];
  nativeReferences?: Array<Extract<PublishedNativeFile, { kind: 'native-reference' }>>;
  nativeEvidenceOmitted?: number;
  artifacts?: ExecutionArtifact[];
  inputReceipts?: InputConsumptionReceipt[];
  /** Original-Assignment facts replayed by this actual retained Session; never relabelled as new native reads. */
  contextInputReceipts?: InputConsumptionReceipt[];
  /** Exact launch/live payloads; IDs alone cannot establish a routing revision. */
  inputRecords?: ExecutionInput[];
  returnedInputs?: Array<{ inputId: string; routeRevision: number; reason: string; remainderText?: string }>;
  pendingNativeReports?: Array<{
    call: ManagedNativeToolCall;
    result: { isError?: boolean; error?: string };
  }>;
  nativeReportError?: string;
}
function workerStartContext(
  spec: AssignmentExecutionSpec,
  stagedArtifacts: Record<string, string>,
  localMaterialPaths: Record<string, string>,
): WorkerStartContext {
  const inputs = spec.inputs;
  // Older Tasks and explicit creation have no Router title. Their label stays stable across assignments.
  const title = spec.title || `浠诲姟 ${spec.taskId.slice(0, 8)}`;
  const criteria = spec.criteria.filter((criterion) => !inputs.some((input) => input.text === criterion));
  const priorTransfers = spec.session
    ? inputs.flatMap((input) =>
        input.returnedRemainder ? [{ inputId: input.id, returnedRemainder: input.returnedRemainder }] : [],
      )
    : [];
  const recovery = spec.recovery;
  return {
    taskId: spec.taskId,
    title,
    ...(criteria.length ? { criteria } : {}),
    authorization: spec.authorization,
    ...(spec.memory.length ? { memory: spec.memory } : {}),
    ...(Object.keys(localMaterialPaths).length ? { localMaterialPaths } : {}),
    ...(Object.keys(stagedArtifacts).length ? { localRecoveryArtifacts: stagedArtifacts } : {}),
    ...(priorTransfers.length ? { priorTransfers } : {}),
    ...(recovery
      ? {
          recovery: {
            ...(recovery.confirmedProgress.length ? { confirmedProgress: recovery.confirmedProgress } : {}),
            ...(recovery.artifacts.length ? { artifacts: recovery.artifacts } : {}),
            ...(recovery.unresolvedIssues.length ? { unresolvedIssues: recovery.unresolvedIssues } : {}),
            ...(recovery.collaborations.length ? { collaborations: recovery.collaborations } : {}),
            ...(recovery.work?.length
              ? { work: recovery.work.map(({ result: _result, ...record }) => record) }
              : {}),
          },
        }
      : {}),
  };
}

interface LiveAssignment {
  snapshot: Snapshot;
  handle: WorkerHandle;
  completion: Promise<void>;
  pause?: WorkerIssue;
  stopRequested: boolean;
  /** Actual local handle closure, independent of the completion callback awaiting it. */
  stopOperation?: Promise<boolean>;
}
export interface NativeGatewayOptions {
  resolveWorkspaceRoot?(selection: NonNullable<AssignmentExecutionSpec['workspace']>): Promise<string>;
  onActivity?: import('../../../kernel/execution/contracts.js').WorkerActivitySink;
  harness: string;
  runtimeFactory: NativeGatewayFactory;
  work?: NativeWorkController;
  capabilityOverrides?: Partial<HarnessCapabilities>;
  requiresTrustedNative?: boolean;
  nodeId: string;
  dataDir: string;
  resources: Record<string, string>;
  artifactRoot: string;
  modelProfiles: Record<string, NativeGatewayModel>;
  defaultModel?: (assignmentId: string) => NativeGatewayModel | undefined | Promise<NativeGatewayModel | undefined>;
  agentProfiles?: Record<string, NativeGatewayProfile>;
  bridge: WorkerBridge;
  onArtifact?: (artifact: ExecutionArtifact, content?: Uint8Array) => Promise<ExecutionArtifact>;
}
const capabilities: HarnessCapabilities = {
  persistentSession: true,
  liveInput: true,
  structuredIssues: true,
  memoryRequest: true,
  learningProposal: true,
  cooperativeStop: true,
  detachable: true,
  inputConsumption: true,
  backgroundWork: true,
  subagents: true,
  inputHandback: true,
  inputQuestionResolution: false,
  inputSteer: true,
  inputFollowup: true,
  passiveContext: true,
  referenceWake: true,
};
export class NativeWorkerGateway implements WorkerGateway {
  private readonly starting = new Map<
    string,
    {
      taskId: string;
      workerId: string;
      epoch: number;
      promise: Promise<ControlReceipt & { session?: SessionLocator }>;
    }
  >();
  private readonly live = new Map<string, LiveAssignment>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly reporting = new Map<string, Promise<void>>();
  private readonly work?: NativeWorkController;
  private readonly businessNames = new Set([...workerMcpToolNames].map((name) => 'mcp__x_agent__' + name));
  constructor(private readonly options: NativeGatewayOptions) {
    this.work = options.work;
  }
  capabilities(placement: WorkerPlacement): HarnessCapabilities {
    if (placement.harness !== this.options.harness || placement.nodeId !== this.options.nodeId)
      throw new Error('Unsupported local Harness placement');
    const profiles = Object.values(this.options.agentProfiles ?? {});
    return {
      ...capabilities,
      ...(profiles.some(profile => profile.managedWork) && {
        backgroundWork: profiles.some(profile => profile.managedWork?.jobs !== false),
        subagents: profiles.some(profile => profile.managedWork?.subagents !== false),
      }),
      ...this.options.capabilityOverrides,
    };
  }
  private path(assignmentId: string): string {
    return join(
      this.options.dataDir,
      'execution-journal',
      createHash('sha256').update(assignmentId).digest('hex') + '.json',
    );
  }
  private persist(snapshot: Snapshot): Promise<void> {
    this.snapshots.set(snapshot.spec.assignmentId, snapshot);
    const content = JSON.stringify(snapshot);
    const prior = this.writes.get(snapshot.spec.assignmentId) ?? Promise.resolve();
    const work = prior
      .catch(() => {})
      .then(async () => {
        const target = this.path(snapshot.spec.assignmentId);
        await writeJsonAtomic(target, content);
      });
    this.writes.set(snapshot.spec.assignmentId, work);
    return work;
  }
  private async load(assignmentId: string): Promise<Snapshot | undefined> {
    const known = this.snapshots.get(assignmentId);
    if (known) return known;
    try {
      const value = JSON.parse(await readFile(this.path(assignmentId), 'utf8')) as Snapshot;
      if (value.version !== 1) throw new Error('Unsupported Worker assignment journal format');
      if (value.spec.assignmentId !== assignmentId) throw new Error('Assignment journal identity mismatch');
      const unknownWork = ((await this.work?.observations(assignmentId)) ?? []).filter(
        (work) => work.state === 'unknown',
      );
      if (value.nativeEffects?.some((intent) => intent.state === 'started')) {
        value.nativeEffects = value.nativeEffects.map((intent) =>
          intent.state === 'started' ? { ...intent, state: 'unknown' } : intent,
        );
      }
      if (hasUnknownNativeEffects(value.nativeEffects) || unknownWork.length) {
        value.state = 'paused';
        const unresolved = (value.nativeEffects ?? []).filter(
          (intent) => intent.state === 'unknown' && intent.effect !== 'read',
        );
        value.report = {
          assignmentId: value.spec.assignmentId,
          epoch: value.spec.epoch,
          outcome: 'paused',
          text: 'The native Agent process restarted while a tool outcome was unknown. Reconcile its actual effect before continuing.',
          artifacts: value.artifacts ?? value.report?.artifacts ?? [],
          sources: value.sources,
          nativeEffects: nativeObservations(value.nativeEffects),
          session: value.session,
          issue: {
            id: `native-reconcile:${assignmentId}`,
            kind: 'needs_decision',
            question: `Confirm the outcome of these native tools or managed work before resuming: ${[...unresolved.map((intent) => `${intent.toolName} (${intent.toolCallId})`), ...unknownWork.map((work) => `${work.kind} (${work.id})`)].join(', ')}`,
            sourceRefs: unresolved.map((intent) => `native-call:${assignmentId}:${intent.toolCallId}`),
          },
        };
        await this.persist(value);
        return value;
      }
      if (['starting', 'running'].includes(value.state)) {
        const submitted = value.events.findLast((event) => event.report?.readyReported)?.report;
        const covered = new Set(value.events.flatMap((event) => event.report?.handledInputIds ?? []));
        const hasUnfinishedInput = value.inputRecords?.some(input =>
          input.role !== 'reference' && !covered.has(input.id) &&
          !value.returnedInputs?.some(item => item.inputId === input.id && !item.remainderText));
        const ready = hasUnfinishedInput ? undefined : submitted;
        value.state = ready ? 'result' : 'interrupted';
        value.report = ready ?? {
          assignmentId: value.spec.assignmentId,
          epoch: value.spec.epoch,
          outcome: 'interrupted',
          text: 'Execution process restarted; scheduler must reconcile and resume',
          artifacts: value.artifacts ?? [],
          sources: value.sources,
          nativeEffects: nativeObservations(value.nativeEffects),
          session: value.session,
        };
        await this.persist(value);
      }
      this.snapshots.set(assignmentId, value);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  private event(
    snapshot: Snapshot,
    type: WorkerEvent['type'],
    fields: Partial<WorkerEvent> = {},
  ): Promise<void> {
    snapshot.events.push({
      id: randomUUID(),
      assignmentId: snapshot.spec.assignmentId,
      epoch: snapshot.spec.epoch,
      at: new Date().toISOString(),
      type,
      ...fields,
      ...(fields.text === '' ? { text: undefined } : {}),
    });
    let excess = snapshot.events.length - 1000;
    if (excess > 0)
      snapshot.events = snapshot.events.filter((event) => {
        if (excess === 0 || event.report?.readyReported || (event.type === 'started' && event.inputId)) return true;
        excess--;
        return false;
      });
    const persisted = this.persist(snapshot);
    // Callers that acknowledge a submission await this same write.
    void persisted.catch(() => {});
    return persisted;
  }
  private async assertActive(spec: AssignmentExecutionSpec): Promise<void> {
    if (this.live.get(spec.assignmentId)?.pause || this.live.get(spec.assignmentId)?.stopRequested)
      throw Object.assign(new Error('Assignment is paused or stopping'), { code: 'MODEL_CONTEXT_STALE' });
    if (this.options.bridge.checkActive && !(await this.options.bridge.checkActive(spec)))
      throw Object.assign(new Error('Execution authorization or Assignment epoch is stale'), {
        code: 'MODEL_CONTEXT_STALE',
      });
  }
  private async flushNativeReports(snapshot: Snapshot): Promise<void> {
    const prior = this.reporting.get(snapshot.spec.assignmentId);
    if (prior) return prior;
    const operation = (async () => {
      for (const pending of [...(snapshot.pendingNativeReports ?? [])]) {
        try {
          if (!this.options.bridge.afterNativeTool) throw Error('Native result bridge is unavailable');
          await this.options.bridge.afterNativeTool(snapshot.spec, pending.call, pending.result);
          snapshot.pendingNativeReports = snapshot.pendingNativeReports?.filter((item) => item !== pending);
          if (snapshot.nativeReportError) {
            this.event(snapshot, 'progress', {
              runtimeNotice: { code: 'NATIVE_REPORT_PENDING', state: 'resolved' },
              text: 'The Router has received the previously pending native execution result.',
            });
            snapshot.nativeReportError = undefined;
          }
          await this.persist(snapshot);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (snapshot.nativeReportError !== message)
            this.event(snapshot, 'progress', {
              runtimeNotice: { code: 'NATIVE_REPORT_PENDING', state: 'retrying' },
              text: `The native tool already returned its actual result; management reporting is pending and will retry. Do not repeat the action. ${message}`,
            });
          snapshot.nativeReportError = message;
          await this.persist(snapshot);
          break;
        }
      }
    })();
    this.reporting.set(snapshot.spec.assignmentId, operation);
    try {
      await operation;
    } finally {
      this.reporting.delete(snapshot.spec.assignmentId);
    }
  }
  async start(spec: AssignmentExecutionSpec): Promise<ControlReceipt & { session?: SessionLocator }> {
    return this.launch(spec);
  }
  private async launch(
    spec: AssignmentExecutionSpec,
    continuation?: ExecutionInput,
  ): Promise<ControlReceipt & { session?: SessionLocator }> {
    const pending = this.starting.get(spec.assignmentId);
    if (pending) {
      if (
        pending.taskId !== spec.taskId ||
        pending.workerId !== spec.workerId ||
        pending.epoch !== spec.epoch
      )
        throw new Error('Assignment identity conflict');
      return pending.promise;
    }
    const promise = this.startNative(spec, continuation);
    this.starting.set(spec.assignmentId, {
      taskId: spec.taskId,
      workerId: spec.workerId,
      epoch: spec.epoch,
      promise,
    });
    try {
      return await promise;
    } finally {
      this.starting.delete(spec.assignmentId);
    }
  }
  private async startNative(
    spec: AssignmentExecutionSpec,
    continuation?: ExecutionInput,
  ): Promise<ControlReceipt & { session?: SessionLocator }> {
    const advertised = this.capabilities(spec.placement);
    const existing = await this.load(spec.assignmentId);
    if (existing) {
      if (
        existing.spec.taskId !== spec.taskId ||
        existing.spec.workerId !== spec.workerId ||
        existing.spec.epoch !== spec.epoch
      )
        throw new Error('Assignment identity conflict');
      if (!continuation)
        return {
          commandId: `start:${spec.assignmentId}`,
          assignmentId: spec.assignmentId,
          stage: 'confirmed',
          scope: 'local_assignment',
          state: existing.state,
          session: existing.session,
        };
    }
    const override = spec.modelProfileId === 'default' ? await this.options.defaultModel?.(spec.assignmentId) : undefined;
    const localModel = override ?? this.options.modelProfiles[spec.modelProfileId];
    const profile = localModel && {
      ...localModel,
      ...(spec.workerPreset?.model ? { model: spec.workerPreset.model } : {}),
    };
    if (!profile)
      throw Object.assign(new Error('Model profile is not configured on this node'), { code: 'NOT_STARTED' });
    const agentProfileId = spec.agentProfileId ?? 'default';
    const grant = spec.authorization.nativeAgent;
    if (grant && ((grant.harness ?? 'pi') !== this.options.harness || grant.profileId !== agentProfileId))
      throw Object.assign(new Error('Native Worker authorization belongs to another Harness or Profile'), {
        code: 'NOT_STARTED',
      });
    if (this.options.requiresTrustedNative && grant?.trust !== 'trusted-native')
      throw Object.assign(new Error('CLI Workers require an explicitly authorized native Profile'), {
        code: 'NOT_STARTED',
      });
    if (
      !advertised.memoryRequest &&
      (spec.memory.length ||
        spec.recovery?.memory.length ||
        (spec.session && spec.sessionHasMemory !== false))
    )
      throw Object.assign(
        new Error('This native client cannot verify private memory before each model request'),
        { code: 'NOT_STARTED' },
      );
    const agentProfile =
      this.options.agentProfiles?.[agentProfileId] ??
      (!this.options.agentProfiles && agentProfileId === 'default' ? {} : undefined);
    if (!agentProfile)
      throw Object.assign(
        new Error(`${this.options.harness} Agent profile ${agentProfileId} is not configured on this node`),
        {
          code: 'NOT_STARTED',
        },
      );
    if (
      (agentProfile.id && agentProfile.id !== agentProfileId) ||
      (spec.agentProfileRevision && spec.agentProfileRevision !== agentProfile.revision) ||
      (grant?.revision && grant.revision !== agentProfile.revision)
    )
      throw Object.assign(
        new Error('The local native Agent profile revision does not match this Assignment'),
        {
          code: 'NOT_STARTED',
        },
      );
    const artifacts: ExecutionArtifact[] = existing?.artifacts ?? [];
    const snapshot: Snapshot = {
      ...existing,
      version: 1,
      spec,
      state: 'starting',
      events: existing?.events ?? [],
      inputs: existing?.inputs ?? [],
      artifacts,
      inputRecords: continuation
        ? [...(existing?.inputRecords ?? []).filter(input => input.id !== continuation.id), continuation]
        : spec.inputs.map((input) => ({ ...input })),
      contextInputReceipts: existing?.contextInputReceipts ?? spec.retainedReads,
      report: undefined,
    };
    let pause: WorkerIssue | undefined;
    let materialQuestion: WorkerIssue | undefined;
    let handle: WorkerHandle | undefined;
    let readyResult: ExecutionReport | undefined;
    let previousArtifactIds = new Set(
      snapshot.events.flatMap(event => event.report?.artifacts.map(artifact => artifact.id) ?? []),
    );
    let savingReady: Promise<unknown> = Promise.resolve();
    let progressText: string | undefined;
    let unsubmittedText: string | undefined;
    let reportedFailure: string | undefined;
    let boundaryInterruption: string | undefined;
    let activitySequence = existing?.activity?.at(-1)?.sequence ?? 0;
    let activityWarningEmitted = false;
    const recordActivity = (event: NativeWorkerEvent) => {
      const item = workerActivity(event, ++activitySequence, profile.apiKey);
      try {
        this.options.onActivity?.(spec, item);
      } catch (error) {
        // Losing a display event must not change a tool result or skip its execution receipt.
        if (!activityWarningEmitted) {
          activityWarningEmitted = true;
          process.emitWarning(`Could not record activity for ${spec.assignmentId}: ${error instanceof Error ? error.message : error}`);
        }
      }
      if (item.type === 'input') return;
      // The compact observation remains compatible with already deployed nodes.
      const activity = (snapshot.activity ??= []);
      const previous = activity.at(-1);
      let text = (['text', 'reply', 'error'].includes(item.type) ? item.text : event.nativeType)?.slice(-1024);
      if (item.type === 'text' && previous?.type === 'text') {
        text = ((previous.text ?? '') + (text ?? '')).slice(-1024);
        activity.pop();
      }
      activity.push({
        sequence: item.sequence, at: item.at, type: item.type,
        ...(text && { text }),
        ...(item.toolName && { toolName: item.toolName }),
        ...(item.codexPermissions && { codexPermissions: item.codexPermissions }),
      });
      if (activity.length > 48) activity.shift();
    };
    const recordInput = async (receipt: NativeInputReceipt) => {
      if (receipt.taskId !== spec.taskId) throw new Error('Native input receipt belongs to another Task');
      const origin =
        receipt.assignmentId === spec.assignmentId ? snapshot : await this.load(receipt.assignmentId);
      if (!origin || origin.spec.taskId !== spec.taskId)
        throw new Error('Native input receipt has no original Assignment');
      const existing = origin.inputReceipts?.find((input) => input.inputId === receipt.inputId);
      const fact: InputConsumptionReceipt = {
        id: receipt.id,
        inputId: receipt.inputId,
        taskId: spec.taskId,
        assignmentId: origin.spec.assignmentId,
        epoch: origin.spec.epoch,
        stage: receipt.stage,
        nativeMessageId: receipt.nativeMessageId,
        nativeEntryId: receipt.nativeEntryId,
        coveredByEntryId: receipt.coveredByEntryId,
        session: {
          kind: 'native',
          harness: this.options.harness,
          nodeId: this.options.nodeId,
          opaqueRef: receipt.sessionRef,
          contextGeneration:
            origin.session?.contextGeneration ??
            origin.spec.session?.contextGeneration ??
            origin.spec.sessionGeneration ??
            1,
        },
        at: receipt.at,
        evidence: receipt.evidence,
        delivery: receipt.delivery ?? existing?.delivery,
      };
      const rank = { queued: 0, read: 1, covered: 2 };
      const supplied = (snapshot.inputRecords ?? spec.inputs).find((input) => input.id === fact.inputId);
      const passive =
        fact.delivery?.appliedTiming === 'passive' ||
        (supplied &&
          resolveInputDelivery(supplied.role ?? 'work', supplied.deliveryIntent).timing === 'passive');
      const retainedSession = snapshot.session ?? spec.session;
      const currentSession =
        origin === snapshot ||
        (retainedSession?.opaqueRef === receipt.sessionRef &&
          retainedSession.contextGeneration === fact.session?.contextGeneration);
      if (currentSession && !passive && fact.stage === 'read' && (!existing || existing.stage === 'queued')) {
        progressText = undefined;
        if (supplied && supplied.role !== 'reference') {
          materialQuestion = undefined;
          unsubmittedText = undefined;
          // A new native work input starts its own reply; previously submitted text stays in the journal.
          readyResult = undefined;
        }
      }
      if (origin === snapshot && supplied && supplied.role !== 'reference' && fact.stage === 'read' &&
          (!existing || existing.stage === 'queued')) {
        recordActivity({ type: 'input', nativeMessageId: receipt.nativeEntryId ?? receipt.nativeMessageId, text: supplied.text });
      }
      if (!existing || rank[fact.stage] > rank[existing.stage]) {
        origin.inputReceipts = [
          ...(origin.inputReceipts ?? []).filter((input) => input.inputId !== fact.inputId),
          fact,
        ];
        await this.persist(origin);
      }
      const retained = snapshot.session ?? spec.session;
      if (
        origin !== snapshot &&
        retained &&
        retained.opaqueRef === receipt.sessionRef &&
        retained.contextGeneration === fact.session?.contextGeneration
      ) {
        const observed = snapshot.contextInputReceipts?.find((value) => value.inputId === fact.inputId);
        if (!observed || rank[fact.stage] > rank[observed.stage]) {
          snapshot.contextInputReceipts = [
            ...(snapshot.contextInputReceipts ?? []).filter((value) => value.inputId !== fact.inputId),
            fact,
          ];
          await this.persist(snapshot);
        }
      }
      await this.work?.noteInput(receipt, spec.assignmentId);
    };
    const active = async () => {
      if (readyResult) throw new Error('This assignment has already reported ready');
      try {
        await this.assertActive(spec);
      } catch (error) {
        if (!pause) {
          const value = error as { code?: string; message?: string };
          boundaryInterruption = `${value.code ?? 'MODEL_BOUNDARY_UNAVAILABLE'}: ${value.message ?? 'Execution context could not be admitted'}`;
        }
        throw error;
      }
      if (pause) throw new Error('Assignment paused pending Router decision');
    };
    const knownInputs = () => snapshot.inputRecords ?? spec.inputs;
    const returned = (input: ExecutionInput) =>
      snapshot.returnedInputs?.some(
        (value) =>
          value.inputId === input.id &&
          value.routeRevision === (input.routeRevision ?? 1) &&
          !value.remainderText,
      ) ?? false;
    const workInput = (id: unknown): ExecutionInput => {
      if (typeof id !== 'string' || !id.trim()) throw new Error('A concrete inputId is required');
      const input = knownInputs().find((value) => value.id === id);
      if (!input) throw new Error('Input was not supplied to this Worker Assignment');
      if (input.role === 'reference') throw new Error('Reference context has no work ownership to change');
      return input;
    };
    const currentCoverage = () =>
      knownInputs()
        .filter(
          (input) =>
            input.role !== 'reference' &&
            !returned(input) &&
            [...(snapshot.inputReceipts ?? []), ...(snapshot.contextInputReceipts ?? [])].some(
              (receipt) =>
                receipt.inputId === input.id && (receipt.stage === 'read' || receipt.stage === 'covered'),
            ),
        )
        .map((input) => input.id);
    const issue = (kind: WorkerIssue['kind'], input: Record<string, unknown>): unknown => {
      if (typeof input.question !== 'string' || !input.question.trim())
        throw new Error('Issue needs a concrete question');
      const ordinaryMaterial = kind === 'needs_input' && input.origin !== 'native_ui';
      const blocking = !ordinaryMaterial || input.blocking === true;
      const request: WorkerIssue = {
        id: typeof input.id === 'string' ? input.id : randomUUID(),
        kind,
        question: input.question,
        sourceRefs: Array.isArray(input.sourceRefs) ? input.sourceRefs.map(String) : [],
        recipientId: typeof input.recipientId === 'string' ? input.recipientId : undefined,
        requestedScope:
          !ordinaryMaterial && Array.isArray(input.requestedScope)
            ? input.requestedScope.map(String)
            : undefined,
        ...(ordinaryMaterial
          ? { origin: 'worker_material' as const, afterInputId: currentCoverage().at(-1) }
          : input.origin === 'native_ui'
            ? { origin: 'native_ui' as const }
            : {}),
        blocking,
      };
      if (ordinaryMaterial) {
        if (!materialQuestion?.blocking || blocking) materialQuestion = request;
        this.event(snapshot, kind, { issue: request });
        return {
          id: request.id,
          status: 'recorded',
          blocking,
          instruction: blocking
            ? 'The Router will present this question. End this turn normally and wait for the answer as a follow-up. Report ready once the required material is available and the work is complete.'
            : 'The Router will present this question. Continue independent authorized work or end the turn to wait. When all required input is available and the work is ready, submit the deliverable with report state=ready.',
        };
      }
      pause = request;
      const active = this.live.get(spec.assignmentId);
      if (active) active.pause = pause;
      this.event(snapshot, kind, { issue: pause });
      return {
        id: pause.id,
        status: 'recorded',
        blocking: true,
        instruction: 'Stop further actions. The Router will resolve this question.',
      };
    };
    const object = (properties: Record<string, unknown>, required: string[]) => ({
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    });
    const string = { type: 'string' };
    const strings = { type: 'array', items: string };
    const recordSource = async (resource: string, content: string | Uint8Array, nodeId: string) => {
      const isText = typeof content === 'string';
      const text = isText ? content : '';
      const contentHash = createHash('sha256').update(content).digest('hex');
      const id = `source-${createHash('sha256').update(nodeId).update('\0').update(resource).update('\0').update(contentHash).digest('hex')}`;
      const previous = snapshot.sourceReferences?.find((source) => source.id === id);
      if (previous && (!isText || previous.capturedSourceId)) return { id, contentHash };
      const bytes = isText ? Buffer.byteLength(text) : content.byteLength;
      const used = (snapshot.sources ?? []).reduce(
        (total, source) => total + Buffer.byteLength(source.text),
        0,
      );
      const hasSlot = isText && (snapshot.sources?.length ?? 0) < 16;
      const available = hasSlot ? Math.min(64_000, Math.max(0, 1_000_000 - used)) : 0;
      let captured = '';
      if (bytes <= available) captured = text;
      else if (available > 512) {
        const suffix = sourceExcerptSuffix(resource, contentHash, bytes);
        captured = boundedUtf8(text, available - Buffer.byteLength(suffix)) + suffix;
      }
      let capturedSourceId: string | undefined;
      if (hasSlot && (captured || !bytes)) {
        const capturedHash = createHash('sha256').update(captured).digest('hex');
        capturedSourceId = `source-${createHash('sha256').update(nodeId).update('\0').update(resource).update('\0').update(capturedHash).digest('hex')}`;
        if (!snapshot.sources?.some((source) => source.id === capturedSourceId))
          snapshot.sources = [
            ...(snapshot.sources ?? []),
            {
              id: capturedSourceId,
              resource,
              text: captured,
              contentHash: capturedHash,
              nodeId,
            },
          ];
      }
      snapshot.sourceReferences = [
        ...(snapshot.sourceReferences ?? []).filter(source => source.id !== id),
        {
          id,
          resource: boundedUtf8(resource, 4000),
          nodeId,
          contentHash,
          bytes,
          capturedBytes: Buffer.byteLength(captured),
          ...(capturedSourceId ? { capturedSourceId } : {}),
        },
      ].slice(-64);
      if (captured !== text)
        this.event(snapshot, 'progress', {
          text: `Evidence snapshot is bounded; ${captured ? 'an excerpt' : 'a source reference'} was retained for ${boundedUtf8(resource, 300)} (sha256 ${contentHash}, ${bytes} bytes). The actual read result remains available to the Worker; no owner approval is needed.`,
        });
      await this.persist(snapshot);
      return { id, contentHash };
    };
    const interaction = (error: unknown, uiKind?: 'confirm' | 'input' | 'select' | 'editor'): void => {
      const value = error as {
        code?: string;
        question?: string;
        message?: string;
        interactionKind?: string;
        decisionId?: string;
        sourceRefs?: string[];
        disposition?: string;
      };
      if (value.code === 'NATIVE_INTERACTION_REQUIRED') {
        if (value.disposition === 'rejected') return;
        const kind: WorkerIssue['kind'] = uiKind
          ? uiKind === 'confirm'
            ? 'needs_decision'
            : 'needs_input'
          : value.interactionKind === 'profile' || value.interactionKind === 'disclosure'
            ? 'scope_change'
            : value.interactionKind === 'input' || value.interactionKind === 'recipient'
              ? 'needs_input'
              : 'needs_decision';
        issue(kind, {
          origin: 'native_ui',
          blocking: true,
          id: value.decisionId,
          question: value.question ?? value.message ?? 'The native Agent needs a Router response',
          sourceRefs: value.sourceRefs,
        });
        // Never wait for idle from inside an extension/UI callback.
        queueMicrotask(() => {
          if (handle) void handle.stop().catch(() => {});
        });
      }
    };
    const nativeCall = (call: NativeToolCall): ManagedNativeToolCall =>
      classifyNativeTool(call, agentProfile.toolPolicies);
    const sharedWorkspace = spec.workspace ? spec.workspace.kind !== 'task' : !!agentProfile.workspaceDir;
    const nativePublished = new Map<string, { id: string; explicit: boolean }>();
    const publishNativeArtifact = async (
      path: string,
      name?: string,
      origin: 'explicit' | 'native' | 'scan' = 'explicit',
      nativeWriteHash?: string,
    ) => {
      if (!spec.authorization.writeResources.length) throw new Error('Task cannot publish artifacts');
      const published = await readNativeArtifact(cwd, path, name);
      const previous = nativePublished.get(published.path);
      if (sharedWorkspace && origin === 'native' && (!nativeWriteHash || published.contentHash !== nativeWriteHash)) {
        // A partial edit or another writer's bytes cannot establish ownership of the complete file.
        if (previous && !previous.explicit) {
          const index = artifacts.findIndex((item) => item.id === previous.id);
          if (index >= 0) artifacts.splice(index, 1);
          nativePublished.delete(published.path);
        }
        return;
      }
      if (published.kind === 'native-reference' || (published.kind === 'bytes' && !this.options.onArtifact)) {
        const retained = published.kind === 'native-reference' ? published : {
          kind: 'native-reference' as const, path: published.path, name: published.name, bytes: published.bytes,
          contentHash: published.contentHash, reason: 'No artifact byte store is connected to this execution node.',
        };
        snapshot.nativeReferences = [...(snapshot.nativeReferences ?? []).filter(item => item.path !== retained.path), retained];
        await this.persist(snapshot);
        this.event(snapshot, 'progress', {
          text: `Native file retained on ${this.options.nodeId}: ${retained.path}. ${retained.reason}`,
        });
        return { published: false, delivery: 'native_reference', nodeId: this.options.nodeId, ...retained };
      }
      // The retained workspace may still contain already submitted outputs from an earlier execution.
      if (
        origin === 'scan' &&
        !nativePublished.has(published.path) &&
        (spec.recovery?.artifacts.some(
          (item) => item.name === published.name && item.contentHash === published.contentHash,
        ) || existing?.artifacts?.some(item => item.locator === published.path && item.contentHash === published.contentHash))
      )
        return;
      let artifact: ExecutionArtifact = {
        id: randomUUID(),
        taskId: spec.taskId,
        assignmentId: spec.assignmentId,
        name: published.name,
        mediaType: published.kind === 'text' ? 'text/plain; charset=utf-8' : published.mediaType,
        ...(published.kind === 'text' ? { text: published.text } : {}),
        locator: published.path,
        contentHash: published.contentHash,
        bytes: published.bytes,
      };
      const prior = previous && artifacts.find((item) => item.id === previous.id);
      if (previous && prior?.contentHash === published.contentHash) {
        if (origin === 'explicit') previous.explicit = true;
        if (origin !== 'scan') previousArtifactIds.delete(prior.id);
        return { published: true, artifact: prior };
      }
      if (this.options.onArtifact)
        artifact = await this.options.onArtifact(artifact, published.kind === 'bytes' ? published.content : undefined);
      if (previous) {
        const at = artifacts.findIndex((item) => item.id === previous.id);
        if (at >= 0) artifacts.splice(at, 1);
      }
      if (!artifacts.some((item) => item.id === artifact.id)) artifacts.push(artifact);
      nativePublished.set(published.path, { id: artifact.id, explicit: origin === 'explicit' });
      await this.persist(snapshot);
      return { published: true, artifact };
    };
    const beforeNativeTool = async (call: NativeToolCall): Promise<void> => {
      // The application validates both new dispositions and idempotent acknowledgements.
      // A completed handback may have already made the Task inactive before its RPC reply arrives.
      if (call.toolName === 'mcp__x_agent__input_handback') return;
      await active();
      if (this.businessNames.has(call.toolName)) return;
      const classified = nativeCall(call);
      if (snapshot.nativeEffects?.some((intent) => intent.toolCallId === call.toolCallId)) {
        issue('needs_decision', {
          question: `The native model reused tool call identity ${call.toolCallId}. Confirm the previous effect before requesting a new action.`,
          sourceRefs: [`native-call:${spec.assignmentId}:${call.toolCallId}`],
        });
        throw new Error('A native tool call identity cannot execute twice within one Assignment');
      }
      try {
        const grant = spec.authorization.nativeAgent;
        if (
          grant &&
          ((grant.harness ?? 'pi') !== this.options.harness ||
            grant.profileId !== agentProfileId ||
            (grant.revision && grant.revision !== agentProfile.revision))
        ) {
          issue('scope_change', {
            question: 'The native Agent profile grant does not match this local profile revision',
            requestedScope: [`nativeAgent:${agentProfileId}:trusted-native`],
          });
          throw new Error('Native Agent profile authorization is stale');
        }
        if (this.options.bridge.beforeNativeTool && this.options.bridge.afterNativeTool)
          await this.options.bridge.beforeNativeTool(spec, classified);
        else {
          issue('scope_change', {
            question: `The Router native management bridge is unavailable for profile ${agentProfileId}; restore it before using ${call.toolName}`,
            requestedScope: [`nativeAgent:${agentProfileId}:trusted-native`],
          });
          throw new Error('Native Agent execution requires its Router management bridge');
        }
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'MODEL_CONTEXT_STALE' || code === 'MODEL_BOUNDARY_UNAVAILABLE')
          boundaryInterruption = `${code}: ${error instanceof Error ? error.message : String(error)}`;
        interaction(error);
        throw error;
      }
      snapshot.nativeEffects = [
        ...(snapshot.nativeEffects ?? []).filter((intent) => intent.toolCallId !== call.toolCallId),
        { ...classified, state: 'started', startedAt: new Date().toISOString() },
      ];
      // The actual SDK invocation must not start until its intent is durable.
      await this.persist(snapshot);
    };
    const afterNativeTool = async (call: NativeToolResult): Promise<void> => {
      if (this.businessNames.has(call.toolName)) return;
      const intent = snapshot.nativeEffects?.find((item) => item.toolCallId === call.toolCallId);
      if (!intent) return; // A denied tool call was not executed.
      const returned: NativeToolIntent = {
        ...intent,
        state: 'result',
        finishedAt: new Date().toISOString(),
        isError: call.isError,
        resultText: nativeResultText(call),
      };
      snapshot.nativeEffects = snapshot.nativeEffects!.map((item) => (item === intent ? returned : item));
      const nativePath = call.input.path ?? call.input.file_path;
      if (!call.isError && typeof nativePath === 'string' && ['write', 'edit'].includes(call.toolName.toLowerCase()) && !call.input.changes) {
        // Hash the complete bytes of this native write; another task may have changed the shared path already.
        const version = call.toolName.toLowerCase() === 'write' && typeof call.input.content === 'string'
          ? createHash('sha256').update(call.input.content).digest('hex') : undefined;
        await recordWrittenFile(call.toolCallId, nativePath, version);
      }
      await this.persist(snapshot); // A later disclosure error cannot erase the already returned execution fact.
      const text = returned.resultText;
      if (text) {
        const bytes = Buffer.byteLength(text);
        const available =
          (snapshot.sources?.length ?? 0) < 16 &&
          (snapshot.sources ?? []).reduce((sum, item) => sum + Buffer.byteLength(item.text), 0) + bytes <=
            1_000_000;
        if (available) {
          const resource = `native-tool:${encodeURIComponent(call.toolCallId)}:${encodeURIComponent(call.toolName)}`;
          const contentHash = createHash('sha256').update(text).digest('hex');
          const id = `source-${createHash('sha256').update(this.options.nodeId).update('\0').update(resource).update('\0').update(contentHash).digest('hex')}`;
          if (!snapshot.sources?.some((source) => source.id === id))
            snapshot.sources = [
              ...(snapshot.sources ?? []),
              { id, resource, contentHash, text, nodeId: this.options.nodeId },
            ];
        } else {
          snapshot.nativeEvidenceOmitted = (snapshot.nativeEvidenceOmitted ?? 0) + 1;
          this.event(snapshot, 'progress', {
            text: 'Additional native output remains in the original Session; the bounded report evidence is an excerpt.',
          });
        }
      }
      const outputPath =
        typeof nativePath === 'string' ? relative(join(cwd, 'outputs'), resolve(cwd, nativePath)) : undefined;
      if (
        spec.authorization.writeResources.length &&
        !call.isError &&
        ['write', 'edit'].includes(call.toolName) &&
        outputPath !== undefined &&
        outputPath &&
        !isAbsolute(outputPath) &&
        outputPath !== '..' &&
        !outputPath.startsWith('..' + (process.platform === 'win32' ? '\\' : '/'))
      ) {
        try {
          const writeHash = sharedWorkspace && call.toolName === 'write' && typeof call.input.content === 'string'
            ? createHash('sha256').update(call.input.content).digest('hex')
            : undefined;
          await publishNativeArtifact(String(nativePath), undefined, 'native', writeHash);
        } catch (error) {
          this.event(snapshot, 'progress', {
            text: `Native ${call.toolName} returned; automatic artifact collection was unavailable. Use the X-Agent publish tool for the final workspace file. ${error instanceof Error ? error.message : ''}`,
          });
        }
      }
      await this.persist(snapshot);
      snapshot.pendingNativeReports = [
        ...(snapshot.pendingNativeReports ?? []),
        { call: nativeCall(call), result: { isError: call.isError } },
      ];
      await this.persist(snapshot);
      await this.flushNativeReports(snapshot);
    };
    const nativeGranted = spec.authorization.nativeAgent?.trust === 'trusted-native';
    const remoteResources = !!spec.placement.toolNodeId && spec.placement.toolNodeId !== this.options.nodeId;
    const tools: WorkerTool[] = [
      {
        name: 'input_handback',
        description:
          'Return work that belongs to another task. Use the inputId on the work message and explain which responsibility it belongs to and why. For a whole input, omit remainderText. For a mixed input, quote the exact passage to return in remainderText and carry out the rest here. The Router handles reassignment. Missing material, permission or a colleague’s result is a reason to wait or ask, not to transfer ownership.',
        schema: object(
          {
            inputId: string,
            reason: string,
            remainderText: {
              type: 'string',
              description: 'Verbatim passage from the original input to return to the Router for reassignment.',
            },
          },
          ['inputId', 'reason'],
        ),
        execute: async (input) => {
          const original = workInput(input.inputId);
          if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 8000)
            throw new Error('Handback needs a bounded concrete reason');
          if (
            input.remainderText !== undefined &&
            (typeof input.remainderText !== 'string' ||
              !input.remainderText.trim() ||
              input.remainderText.length > original.text.length)
          )
            throw new Error('Handback remainder must be a bounded unhandled part of this input');
          if (!this.options.bridge.handbackInput)
            throw new Error('Input handback is unavailable on this Host');
          const request = {
            inputId: original.id,
            routeRevision: original.routeRevision ?? 1,
            reason: input.reason.trim(),
            ...(typeof input.remainderText === 'string' ? { remainderText: input.remainderText.trim() } : {}),
          };
          await this.options.bridge.handbackInput(spec, request);
          if (request.remainderText) {
            snapshot.inputRecords = knownInputs().map((value) =>
              value.id === original.id
                ? { ...value, returnedRemainder: { text: request.remainderText!, reason: request.reason } }
                : value,
            );
          }
          if (
            !snapshot.returnedInputs?.some(
              (value) => value.inputId === original.id && value.routeRevision === request.routeRevision,
            )
          )
            snapshot.returnedInputs = [...(snapshot.returnedInputs ?? []), request];
          await this.persist(snapshot);
          return {
            recorded: true,
            responsibility: {
              inputId: original.id,
              routeRevision: request.routeRevision,
              transferred: request.remainderText ? 'quoted_remainder' : 'whole_input',
              retainedHere: request.remainderText
                ? 'The rest of this original input remains assigned here until handled'
                : 'No remaining work from this input',
              ...(request.remainderText ? { returnedRemainder: request.remainderText } : {}),
            },
            instruction:
              'Continue your other assigned work. The Router owns reassignment of the returned part.',
          };
        },
      },
      {
        name: 'get_resource',
        description: 'Retrieve an authorized resource managed by X-Agent. List a directory with files:inbox/, read a file with files:inbox/name, or retrieve a saved task artifact with artifact:<id>. A text read returns the contents.' +
          (nativeGranted ? ' Request as="file" to create a workspace copy, including for binary material. Use native tools directly for known local paths.' : ''),
        schema: object({ resource: string, as: { type: 'string', enum: nativeGranted ? ['text', 'file'] : ['text'] } }, ['resource']),
        execute: async (input) => {
          await active();
          const source = parseWorkerResource(input.resource);
          if (input.as !== undefined && input.as !== 'file' && input.as !== 'text')
            throw new Error('Unsupported resource representation');
          const asFile = input.as === 'file';
          if (asFile && !nativeGranted) throw new Error('This assignment has no native workspace access');
          if (source.kind === 'artifact') {
            const resource = 'artifact:' + source.id;
            if (asFile) {
              const { path } = await materializeArtifact(source.id);
              return { resource, path };
            }
            if (!this.options.bridge.readArtifact) throw new Error('Artifact reference resolution is unavailable');
            const artifact = await this.options.bridge.readArtifact(spec, source.id);
            await active();
            if (artifact.id !== source.id) throw new Error('Artifact resolver returned another reference');
            await recordSource(resource, artifact.text, this.options.nodeId);
            return { resource, text: artifact.text };
          }
          if (!spec.authorization.readResources.includes(source.name)) throw new Error('Resource is not authorized');
          if (remoteResources && !this.options.bridge.executeTool)
            throw new Error('The selected tool node is unavailable');
          const nodeId = remoteResources ? spec.placement.toolNodeId! : this.options.nodeId;
          const evidenceRef = 'files:' + source.name + '/' + source.path;
          return readWorkerFile(source, asFile, {
            localRoot: this.options.resources[source.name],
            remote: remoteResources ? (command) => this.options.bridge.executeTool!(spec, command) : undefined,
            exposeDirectory: nativeGranted && !remoteResources,
            active,
            stage: async (resource, name, bytes) => {
              const path = await stageWorkerResource(cwd, resource, name, bytes);
              await active();
              await recordSource(evidenceRef, bytes, nodeId);
              return path;
            },
            recordText: text => recordSource(evidenceRef, text, nodeId),
          });
        },
      },
      {
        name: 'publish',
        description: nativeGranted
          ? 'Register an existing workspace file as a task attachment. Supply its path and optionally a display name. published:true returns the stored artifact; published:false returns only a local reference. Submit the accompanying user-facing answer with report(state=ready).'
          : 'Store a text attachment for this task. Supply the file name and its contents. published:true returns the stored artifact. Submit the accompanying user-facing answer with report(state=ready).',
        schema: nativeGranted ? object({ path: string, name: string }, ['path'])
          : object({ name: string, text: string }, ['name', 'text']),
        execute: async (input) => {
          await active();
          if (!spec.authorization.writeResources.length) throw new Error('Task cannot publish artifacts');
          let artifact: ExecutionArtifact;
          if (nativeGranted) {
            if (typeof input.path !== 'string' || !input.path || input.text !== undefined)
              throw new Error('A native workspace file path is required');
            const result = await publishNativeArtifact(input.path, typeof input.name === 'string' ? input.name : undefined);
            if (!result || !('artifact' in result) || !result.artifact) return result;
            artifact = result.artifact;
          } else {
            if (typeof input.text !== 'string' || typeof input.name !== 'string' || !input.name ||
                input.name === '.' || input.name === '..' || /[\\/:\x00-\x1f]/u.test(input.name) || input.path !== undefined)
              throw new Error('A file name and text are required');
            const contentHash = createHash('sha256').update(input.text).digest('hex');
            const existing = artifacts.find(item => item.name === input.name && item.contentHash === contentHash);
            if (existing) artifact = existing;
            else {
              const root = join(this.options.artifactRoot, createHash('sha256').update(spec.taskId).digest('hex'),
                spec.assignmentId, randomUUID());
              await mkdir(root, { recursive: true });
              const saved = await scopedWrite(root, input.name, input.text);
              artifact = {
                id: randomUUID(), taskId: spec.taskId, assignmentId: spec.assignmentId, name: input.name,
                mediaType: 'text/markdown', text: input.text, locator: saved.path, contentHash, bytes: saved.bytes,
              };
              if (this.options.onArtifact) artifact = await this.options.onArtifact(artifact);
              if (!artifacts.some(item => item.id === artifact.id)) artifacts.push(artifact);
              await this.persist(snapshot);
            }
            previousArtifactIds.delete(artifact.id);
          }
          const { id, name, mediaType, contentHash, bytes } = artifact;
          return { published: true, artifact: { id, name, mediaType, contentHash, bytes } };
        },
      },
      {
        name: 'request_decision',
        description:
          'Request the owner’s decision on a business action. State what would happen, to whom, and why a decision is needed. Add requestedScope only for a supported change of authorization. The receipt records a pending decision; wait for its outcome before taking that action. Use a material question for missing facts or preferences. An open native approval stays with its original call.',
        schema: object(
          { question: string, recipientId: string, sourceRefs: strings, requestedScope: strings },
          ['question'],
        ),
        execute: async (input) =>
          issue(
            Array.isArray(input.requestedScope) && input.requestedScope.length
              ? 'scope_change'
              : 'needs_decision',
            input,
          ),
      },
      {
        name: 'propose_learning',
        description:
          'Propose durable knowledge supported by the supplied sourceRefs. Describe the fact or preference and its subject. The Router records a learning proposal; its acceptance and future use are separate decisions.',
        schema: object({ text: string, sourceRefs: strings, subjectId: string }, ['text', 'sourceRefs']),
        execute: async (input) => {
          await active();
          if (!spec.authorization.allowLearning) throw new Error('Learning is not authorized for this task');
          return this.options.bridge.proposeLearning(spec, {
            text: String(input.text),
            sourceRefs: input.sourceRefs as string[],
            subjectId: typeof input.subjectId === 'string' ? input.subjectId : undefined,
          });
        },
      },
      {
        name: 'delegate',
        description: 'Ask an authorized colleague to do a specific part of the task. Name the peer, the outcome needed and sources for any shared material. Set required=true if your deliverable depends on their result. The receipt identifies the requested dependency. Continue independent work and wait for the actual result as an input before reporting a conclusion that relies on it. An acceptance is not the result; do not repeat the delegation or ask the owner for the colleague’s answer.',
        schema: object({ peerId: string, goal: string, sourceRefs: strings, required: { type: 'boolean' } }, [
          'peerId',
          'goal',
          'sourceRefs',
        ]),
        execute: async (input) => {
          await active();
          if (
            !spec.authorization.allowDelegation ||
            !spec.authorization.externalPeers.includes(String(input.peerId))
          )
            throw new Error('Delegation is not authorized');
          return this.options.bridge.delegate(spec, {
            peerId: String(input.peerId),
            goal: String(input.goal),
            sourceRefs: input.sourceRefs as string[],
            required: input.required === true,
          });
        },
      },
      {
        name: 'report',
        description:
          'Submit each independent deliverable once with state=ready and the complete user-facing text, including a short chat answer. Submit a requested bundle together. recorded:true acknowledges recording. The Router receives your draft and handles delivery. For a meaningful update use progress with text. To ask a person for missing material put their answerable question in question: use progress with blocking=false if other work can continue, or blocking=true if it must wait. Use blocked for a blocking material question and failed with text for an actual execution failure. Pending colleague work stays with its dependency; use request_decision for business authorization.',
        schema: object(
          {
            state: { type: 'string', enum: ['progress', 'ready', 'blocked', 'failed'] },
            text: string,
            question: { type: 'string', description: 'The concrete question to deliver to the person who can supply the missing material.' },
            blocking: { type: 'boolean', description: 'Applies to a material question. True if the work must wait for the answer. Setting this on progress text alone does not open a question.' },
            recipientId: string,
            sourceRefs: strings,
          },
          ['state'],
        ),
        execute: async (input, _signal, context) => {
          const state = input.state;
          if (state !== 'ready') await active();
          if (!['progress', 'ready', 'blocked', 'failed'].includes(String(state)))
            throw new Error('Unknown report state');
          if (input.question !== undefined && state !== 'progress' && state !== 'blocked')
            throw new Error('A ready result or failure cannot also request material');
          if (state !== 'ready') {
            progressText = typeof input.text === 'string' ? input.text : undefined;
            if (input.question !== undefined || state === 'blocked') {
              // Account for inputs already read before opening this question.
              for (const receipt of handle?.inputReceipts?.() ?? []) await recordInput(receipt);
              return issue('needs_input', {
                ...input,
                question: input.question ?? input.text,
                ...(state === 'blocked' ? { blocking: true } : {}),
              });
            }
            if (typeof input.text !== 'string' || !input.text.trim())
              throw new Error('A report needs substantive text');
            if (state === 'failed') reportedFailure = input.text;
            this.event(snapshot, state === 'failed' ? 'error' : 'progress', { text: input.text });
            return { recorded: true };
          }
          const replyId = context?.toolCallId ?? randomUUID();
          const submission = savingReady.then(() => submitReady(input, replyId));
          savingReady = submission.catch(() => {});
          return submission;
        },
      },
    ];
    const defaultRoot = join(this.options.dataDir, `${this.options.harness}-workspaces`);
    let cwd: string;
    try {
      const selection = spec.workspace;
      if (selection && (selection.nodeId !== this.options.nodeId || selection.access !== 'write'))
        throw new Error('Workspace is not authorized for native execution on this node');
      if (selection?.replica || selection?.kind === 'registered') {
        if (!selection.rootPath || !this.options.resolveWorkspaceRoot)
          throw new Error('Workspace has no node-authorized checkout');
        cwd = await this.options.resolveWorkspaceRoot(selection);
        if (cwd !== selection.rootPath) throw new Error('Workspace checkout location changed on the execution node');
      } else if (selection?.kind === 'profile') {
        if (!agentProfile.workspaceDir || selection.id !== profileWorkspaceId(this.options.nodeId, profileWorkspaceKey(agentProfile.workspaceDir)))
          throw new Error('The selected native profile no longer offers the requested working directory');
        await mkdir(agentProfile.workspaceDir, { recursive: true });
        cwd = await realpath(agentProfile.workspaceDir);
        if (this.options.resolveWorkspaceRoot)
          cwd = await this.options.resolveWorkspaceRoot({ ...selection, rootPath: cwd });
        if (selection.rootPath && selection.rootPath !== cwd) throw new Error('Native profile workspace root changed');
      } else if (!selection && agentProfile.workspaceDir) {
        await mkdir(agentProfile.workspaceDir, { recursive: true });
        cwd = await realpath(agentProfile.workspaceDir);
      } else {
        await mkdir(defaultRoot, { recursive: true });
        const dir = await resolveBoundedPath(createHash('sha256').update(spec.taskId).digest('hex'), [defaultRoot], true);
        await mkdir(dir, { recursive: true });
        cwd = await resolveBoundedPath(dir, [defaultRoot]);
        if (selection && this.options.resolveWorkspaceRoot)
          cwd = await this.options.resolveWorkspaceRoot({ ...selection, rootPath: cwd });
        if (selection?.rootPath && selection.rootPath !== cwd)
          throw new Error('The task workspace root has changed on the execution node');
      }
    } catch (error) {
      throw Object.assign(new Error(`Worker workspace could not be opened: ${error instanceof Error ? error.message : error}`), { code: 'NOT_STARTED' });
    }
    const recordWrittenFile = async (toolCallId: string, nativePath: string, version?: string) => {
      if (!spec.workspace) return;
      let path: string;
      try {
        const canonical = await resolveBoundedPath(resolve(cwd, nativePath), [cwd]);
        if (!(await lstat(canonical)).isFile()) return;
        path = portableWorkspacePath(relative(cwd, canonical).replaceAll('\\', '/'));
      } catch {
        // A removed, out-of-scope or unrepresentable file supplies no durable VFS reference.
        return;
      }
      const files = (snapshot.workspaceFiles ??= []);
      if (!files.some(file => file.toolCallId === toolCallId && file.path === path))
        files.push({ toolCallId, path, at: new Date().toISOString(), ...(version && { version }) });
    };
    if (spec.authorization.writeResources.length) await mkdir(join(cwd, 'outputs'), { recursive: true });
    const collectOutputs = async () => {
      if (!spec.authorization.writeResources.length || sharedWorkspace) return;
      const outputRoot = join(cwd, 'outputs');
      const output = await lstat(outputRoot).catch((error: unknown) => {
        // A cleanup-only task may legitimately remove its generated output directory.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!output) return;
      if (output.isSymbolicLink()) throw new Error('Automatic outputs directory must not be a link');
      await resolveBoundedPath(outputRoot, [cwd]);
      for (const path of await listBoundedFiles(outputRoot, { maximumFiles: MAX_REPORT_ARTIFACTS }))
        await publishNativeArtifact(path, undefined, 'scan');
    };
    const submitReady = async (input: Record<string, unknown>, replyId: string) => {
      if (typeof input.text !== 'string' || !input.text.trim())
        throw new Error('A ready report needs substantive text');
      const previous = snapshot.events.find((event) => event.report?.replyId === replyId)?.report;
      if (previous) {
        if (
          previous.text !== input.text ||
          (input.handledInputIds !== undefined &&
            JSON.stringify(previous.handledInputIds) !== JSON.stringify(input.handledInputIds))
        )
          throw new Error('A repeated ready invocation changed its submitted reply');
        await this.persist(snapshot);
        return { recorded: true };
      }
      // A retained Session may have acknowledged these native facts in an earlier Assignment,
      // so its callback does not necessarily replay them before this report tool executes.
      // Read the adapter's actual durable receipt view before freezing this report's coverage.
      for (const receipt of handle?.inputReceipts?.() ?? []) await recordInput(receipt);
      if (readyResult) throw new Error('This assignment already has a ready result for this input');
      await active();
      if (materialQuestion?.blocking)
        return {
          recorded: false,
          instruction:
            'This result still needs the material you requested. End the turn normally and wait for the answer as a follow-up.',
        };
      if (await this.work?.awaitingResult(spec))
        return {
          recorded: false,
          instruction: 'Attached work is pending. Resume when its result is available.',
        };
      const coverage = input.handledInputIds;
      if (
        coverage !== undefined &&
        (!Array.isArray(coverage) || !coverage.every((id) => typeof id === 'string'))
      )
        throw new Error('handledInputIds must contain actual input IDs');
      const readCoverage = new Set(currentCoverage());
      const previousCoverage = new Set(
        snapshot.events.flatMap((event) => event.report?.handledInputIds ?? []),
      );
      const newCoverage = [...readCoverage].filter((id) => !previousCoverage.has(id));
      const covered = coverage === undefined ? newCoverage : [...new Set(coverage as string[])];
      for (const id of covered) {
        const original = workInput(id);
        if (returned(original)) throw new Error('A returned input cannot be reported as handled here');
        if (!readCoverage.has(id)) throw new Error('Input was not actually read by this Worker Session');
      }
      await collectOutputs();
      const replyArtifacts = artifacts.filter((artifact) => !previousArtifactIds.has(artifact.id));
      if (replyArtifacts.length > MAX_REPORT_ARTIFACTS)
        throw new Error(`A ready report can contain at most ${MAX_REPORT_ARTIFACTS} attachments. Package the files before submitting.`);
      const report: ExecutionReport = {
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        replyId,
        readyReported: true,
        outcome: 'result',
        text: input.text,
        handledInputIds: covered,
        artifacts: replyArtifacts,
        sources: snapshot.sources?.slice(),
      };
      previousArtifactIds = new Set(artifacts.map((artifact) => artifact.id));
      const persisted = this.event(snapshot, 'reply', { report });
      // Input callbacks can arrive while collecting files or persisting this particular reply.
      readyResult = currentCoverage().some(id => !readCoverage.has(id)) ? undefined : report;
      materialQuestion = undefined;
      await persisted;
      return { recorded: true };
    };
    const controller = this.work;
    controller?.register({
      spec,
      cwd,
      handle: () => handle,
      isLive: () =>
        this.live.has(spec.assignmentId) &&
        !this.live.get(spec.assignmentId)?.stopRequested &&
        !this.live.get(spec.assignmentId)?.pause,
      session: () => snapshot.session,
      authorize: async () => {
        await active();
        if (this.live.get(spec.assignmentId)?.stopRequested)
          throw new Error('Parent Assignment is stopping');
      },
      unknown: (question) => {
        issue('needs_decision', { question });
      },
      changed: () => {
        // Attached work can change what the final result needs to cover.
        return this.persist(snapshot);
      },
    });
    const stagedArtifacts: Record<string, string> = {};
    const materializeArtifact = async (id: string, expectedHash?: string) => {
      if (!nativeGranted) throw Error('Native workspace file access is not authorized');
      const bridge = this.options.bridge;
      let artifact: ArtifactDownload;
      if (bridge.readArtifactBytes) {
        artifact = await bridge.readArtifactBytes(spec, id);
      } else {
        if (!bridge.readArtifact) throw Error('Historical artifact reader is unavailable');
        const textArtifact = await bridge.readArtifact(spec, id);
        const content = Buffer.from(textArtifact.text);
        artifact = { id: textArtifact.id, name: textArtifact.name, mediaType: 'text/plain; charset=utf-8',
          contentHash: createHash('sha256').update(content).digest('hex'), content };
      }
      const { content, ...metadata } = artifact;
      const actualHash = createHash('sha256').update(content).digest('hex');
      if (metadata.id !== id || actualHash !== metadata.contentHash || (expectedHash && actualHash !== expectedHash))
        throw Error('Artifact content identity changed');
      await active();
      const path = await stageWorkerResource(cwd, `artifact:${id}`, metadata.name, content);
      await active();
      return { ...metadata, path };
    };
    if (nativeGranted && (this.options.bridge.readArtifactBytes || this.options.bridge.readArtifact)) {
      for (const ref of spec.recovery?.artifacts ?? []) {
        try {
          stagedArtifacts[ref.id] = (await materializeArtifact(ref.id, ref.contentHash)).path;
        } catch {
          // Keep the existing scoped canonical reader when this device cannot stage the material.
        }
      }
    }
    const limits = agentProfile.managedWork;
    const managedTools =
      nativeGranted && controller && (limits?.jobs !== false || limits?.subagents !== false)
        ? controller.tools(spec, undefined, limits)
        : [];
    const selectedTools = tools.filter((tool) => {
      if (tool.name === 'propose_learning') return spec.authorization.allowLearning;
      if (tool.name === 'delegate')
        return spec.authorization.allowDelegation && spec.authorization.externalPeers.length > 0;
      if (tool.name === 'get_resource')
        return spec.authorization.readResources.length > 0 || (!!(this.options.bridge.readArtifact || this.options.bridge.readArtifactBytes) && (
          !nativeGranted || (spec.recovery?.artifacts ?? []).some(ref => !stagedArtifacts[ref.id]) ||
          spec.inputs.some(input => /\bartifact:[^\s/]+/u.test(input.text))
        ));
      if (tool.name === 'publish') return spec.authorization.writeResources.length > 0;
      return true;
    });
    const recoveredInputs = (spec.pendingWorkResults ?? spec.recovery?.work ?? [])
      .filter(
        (work) =>
          ['completed', 'failed', 'stopped'].includes(work.state) &&
          work.attachment !== 'handed_off' &&
          work.deliveryId &&
          work.resultWake &&
          ['pending', 'queued'].includes(work.resultWake.stage),
      )
      .map((work) => ({
        id: work.deliveryId!,
        text: JSON.stringify({
          kind: 'managed_work_result',
          workId: work.id,
          originalAssignmentId: work.assignmentId,
          workKind: work.kind,
          state: work.state,
          result: work.result
            ? { text: work.result.text?.slice(-64_000), error: work.result.error?.slice(0, 4000) }
            : undefined,
        }),
      }));
    const bindSession = (sessionRef: string) => {
      if (snapshot.session && snapshot.session.opaqueRef !== sessionRef)
        throw Error('Worker returned conflicting native Session references');
      snapshot.session = {
        kind: 'native',
        harness: this.options.harness,
        nodeId: this.options.nodeId,
        opaqueRef: sessionRef,
        contextGeneration: spec.session?.contextGeneration ?? spec.sessionGeneration ?? 1,
      };
      if (spec.workspace && !snapshot.workspace) snapshot.workspace = {
        id: spec.workspace.id, nodeId: this.options.nodeId, rootPath: cwd, confirmedAt: new Date().toISOString(),
      };
    };
    const harness = this.options.runtimeFactory(agentProfile, profile);
    try {
      handle = await harness.start({
        taskId: spec.taskId,
        assignmentId: spec.assignmentId,
        cwd,
        sessionRef: spec.session?.opaqueRef,
        systemPrompt: workerInstructions({
          tools: selectedTools,
          nativeGranted,
          sharedWorkspace,
          memoryRequest: advertised.memoryRequest,
          managedWork: managedTools.length > 0,
          style: spec.workerPreset?.style,
        }),
        settings: spec.workerPreset && {
          model: spec.workerPreset.model,
          effort: spec.workerPreset.effort,
          codexSandbox: spec.workerPreset.codexSandbox,
          codexApprovalPolicy: spec.workerPreset.codexApprovalPolicy,
        },
        prompt: '',
        startContext: workerStartContext(continuation ? { ...spec, memory: [] } : spec, stagedArtifacts, nativeGranted && !remoteResources
          ? Object.fromEntries(spec.authorization.readResources.flatMap(name => {
              const root = this.options.resources[name];
              const ref = fileResourceRoot(name);
              return root && spec.inputs.some(input => input.text.includes(ref)) ? [[ref, resolve(root)]] : [];
            })) : {}),
        initialInputs: [
          ...spec.inputs.filter((input) => !spec.retainedReads?.some((receipt) => receipt.inputId === input.id)),
          ...recoveredInputs,
        ],
        onSessionReady: async (sessionRef) => {
          bindSession(sessionRef);
          await this.persist(snapshot);
        },
        onSessionStatus: (patch) => {
          const parsed = workerSessionStatus.safeParse(patch);
          if (!parsed.success || !Object.keys(parsed.data).length) return;
          snapshot.sessionStatus = sampleWorkerSession(snapshot.sessionStatus, parsed.data, new Date().toISOString());
          // Startup and settlement already flush this journal. Never replace a newer launch's snapshot.
          if (this.snapshots.get(spec.assignmentId) === snapshot)
            void this.persist(snapshot).catch(() => {});
        },
        onInputReceipt: recordInput,
        ...controller?.nativeWorkHooks?.(spec, interaction),
        whenIdle: controller && ((signal) => controller.whenIdle(spec, signal)),
        tools: selectedTools,
        ...(managedTools.length ? { managedWorkTools: managedTools } : {}),
        beforeToolCall: beforeNativeTool,
        afterToolCall: afterNativeTool,
        onResources: async (resources) => {
          snapshot.resources = resources;
          await this.persist(snapshot);
        },
        requestUi: async (request, signal) => {
          signal?.throwIfAborted();
          await active();
          if (!this.options.bridge.requestNativeUi) {
            const message = 'The Router bridge for native Agent questions is unavailable';
            await this.event(snapshot, 'error', { text: message });
            throw new Error(message);
          }
          try {
            for (;;) {
              let answer: boolean | string | undefined;
              try {
                answer = await this.options.bridge.requestNativeUi(spec, request);
              } catch (error) {
                const status = error as { code?: string; interactionKind?: string; disposition?: string; statusCode?: number };
                const pending = status.code === 'NATIVE_INTERACTION_REQUIRED' &&
                  status.interactionKind === 'ui' && status.disposition === 'pending';
                const disconnected = error instanceof Error &&
                  (error.name === 'TimeoutError' || error.name === 'AbortError' ||
                    (error instanceof TypeError && error.message === 'fetch failed'));
                const temporarilyUnavailable = !status.code && [408, 429, 502, 503, 504].includes(status.statusCode ?? 0);
                if (!pending && !disconnected && !temporarilyUnavailable) {
                  interaction(error, request.kind);
                  throw error;
                }
                await wait(2000, undefined, { signal });
                if (this.live.get(spec.assignmentId)?.stopRequested ||
                    !['starting', 'running'].includes(snapshot.state))
                  throw new Error('Native request no longer has a live Assignment');
                continue;
              }
              signal?.throwIfAborted();
              if (!request.permission)
                await this.event(snapshot, 'native_dialog', { nativeDialog: { requestId: request.id, state: 'returned' } });
              return answer;
            }
          } catch (error) {
            await this.event(snapshot, 'native_dialog', { nativeDialog: { requestId: request.id, state: 'closed' } });
            throw error;
          }
        },
        beforeModelRequest: async () => {
          try {
            if (pause || this.live.get(spec.assignmentId)?.stopRequested)
              throw Error('Assignment is paused or stopping');
            await this.flushNativeReports(snapshot);
            await this.options.bridge.beforeModelRequest?.(spec);
          } catch (error) {
            const value = error as { code?: string; message?: string };
            boundaryInterruption = `${value.code ?? 'MODEL_BOUNDARY_UNAVAILABLE'}: ${value.message ?? 'Model context could not be admitted'}`;
            throw error;
          }
        },
        requestMemory: !advertised.memoryRequest
          ? undefined
          : async (query, purpose) => {
              await active();
              try {
                return await this.options.bridge.requestMemory(spec, query, purpose);
              } catch (error) {
                const value = error as {
                  code?: string;
                  disposition?: string;
                  question?: string;
                  decisionId?: string;
                  deliveryId?: string;
                };
                if (value.code !== 'MEMORY_AUTHORIZATION_REQUIRED') throw error;
                if (value.disposition === 'rejected')
                  return {
                    status: 'denied',
                    decisionId: value.decisionId,
                    deliveryId: value.deliveryId,
                    reason: value.question,
                  };
                return issue('needs_decision', {
                  question: value.question ?? 'Memory access requires a Router decision',
                });
              }
            },
        onEvent: async (event) => {
          if (event.type !== 'input') recordActivity(event);
          if (event.type === 'tool_end' && !event.isError && event.toolCallId && event.writtenFiles?.length) {
            for (const path of event.writtenFiles) await recordWrittenFile(event.toolCallId, path);
            await this.persist(snapshot);
          }
          // Session completion text can come from an older Assignment; use only this Assignment's native reply events.
          if (event.type === 'reply' && event.phase !== 'commentary' && event.nativeMessageId)
            unsubmittedText = event.text?.trim() ? event.text : undefined;
          if (event.type === 'tool_end' && (pause || reportedFailure) && handle) {
            void handle.stop().catch(() => {});
          }
          if (event.type === 'status' && event.nativeType === 'agent_settled')
            void this.persist(snapshot).catch(() => {});
        },
      });
    } catch (error) {
      if (spec.session && (error as { code?: string }).code === 'SESSION_UNAVAILABLE') {
        if (continuation && existing) await this.persist(existing);
        throw Object.assign(new Error('Native Session is unavailable on this node'), {
          code: 'SESSION_UNAVAILABLE',
        });
      }
      const knownNotStarted = (error as { code?: string }).code === 'NOT_STARTED';
      snapshot.state = knownNotStarted ? 'failed' : 'unknown';
      if (continuation)
        await this.event(snapshot, 'error', { inputId: continuation.id, text: 'The retained Session could not resume this input.' });
      if (knownNotStarted)
        snapshot.report = {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome: 'failed',
          text: 'The native Session could not start',
          artifacts: [],
          error: error instanceof Error ? error.message : String(error),
        };
      else
        this.event(snapshot, 'error', {
          text: 'The native Harness failed during startup; execution facts must be reconciled before another assignment.',
        });
      await this.persist(snapshot).catch(() => {});
      throw Object.assign(
        new Error(error instanceof Error ? error.message : 'Native Harness could not start'),
        {
          code: knownNotStarted ? 'NOT_STARTED' : 'HARNESS_START_UNCERTAIN',
        },
      );
    }
    bindSession(handle.sessionRef);
    if (continuation && !snapshot.inputs.includes(continuation.id)) snapshot.inputs.push(continuation.id);
    snapshot.state = 'running';
    this.event(snapshot, 'started', continuation ? { inputId: continuation.id } : {});
    const live: LiveAssignment = {
      snapshot,
      handle,
      pause,
      stopRequested: false,
      completion: Promise.resolve(),
    };
    this.live.set(spec.assignmentId, live);
    live.completion = handle.completion
      .then(async (report) => {
        recordActivity({
          type: report.status === 'failed' ? 'error' : 'settled',
          text: report.error || report.status,
        });
        for (const receipt of handle!.inputReceipts?.() ?? []) await recordInput(receipt);
        const waiting =
          live.pause ??
          (materialQuestion &&
          report.status === 'completed' &&
          !live.stopRequested &&
          !reportedFailure &&
          !boundaryInterruption
            ? { ...materialQuestion, blocking: true }
            : undefined);
        let boundaryStopped = false;
        if (boundaryInterruption && live.stopRequested && live.stopOperation) {
          try {
            await live.stopOperation;
            boundaryStopped = true;
          } catch {
            /* A requested but unconfirmed stop is not a stopped fact. */
          }
        }
        const outcome: ExecutionReport['outcome'] =
          readyResult && !live.stopRequested
            ? 'result'
            : waiting
              ? 'paused'
              : reportedFailure
                ? 'failed'
                : boundaryStopped
                  ? 'stopped'
                  : boundaryInterruption && !live.stopRequested
                    ? 'interrupted'
                    : report.status === 'completed'
                      ? 'result'
                      : report.status;
        const ready = outcome === 'result' ? readyResult : undefined;
        const result: ExecutionReport = {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome,
          text:
            reportedFailure ??
            ready?.text ??
            waiting?.question ??
            progressText ??
            (outcome === 'result' ? 'Worker went idle without a ready report.' : (report.error ?? '')),
          ...(ready
            ? {
                replyId: ready.replyId,
                readyReported: true,
                handledInputIds: ready.handledInputIds,
              }
            : outcome === 'result'
              ? { progressOnly: true, ...(unsubmittedText ? { unsubmittedText } : {}) }
              : {}),
          artifacts: ready?.artifacts ?? artifacts,
          sources: ready ? ready.sources : snapshot.sources,
          nativeEffects: nativeObservations(snapshot.nativeEffects),
          inputs: snapshot.inputReceipts,
          work: await this.work?.observations(spec.assignmentId) ?? [],
          issue: waiting,
          session: snapshot.session,
          error: waiting || ready ? undefined : (reportedFailure ?? boundaryInterruption ?? report.error),
          usage: report.usage
            ? {
                input: report.usage.input,
                output: report.usage.output,
                totalTokens: report.usage.totalTokens,
                modelResponses: report.usage.modelResponses,
                estimatedCost: report.usage.cost,
              }
            : undefined,
        };
        snapshot.report = result;
        snapshot.state =
          outcome === 'result'
            ? 'result'
            : outcome === 'paused'
              ? 'paused'
              : outcome === 'failed'
                ? 'failed'
                : outcome === 'interrupted'
                  ? 'interrupted'
                  : 'stopped';
        this.event(
          snapshot,
          ready ? 'result' : outcome === 'failed' ? 'error' : outcome === 'stopped' ? 'stopped' : 'progress',
          { text: result.text },
        );
        await this.persist(snapshot);
        await handle!.dispose();
        this.live.delete(spec.assignmentId);
      })
      .catch(async (error) => {
        snapshot.state = 'failed';
        snapshot.report = {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome: 'failed',
          text: 'Worker completion could not be persisted',
          artifacts,
          error: String(error),
        };
        await this.persist(snapshot);
        await Promise.resolve(handle!.dispose()).catch(() => {});
        this.live.delete(spec.assignmentId);
      });
    // Attach ownership before post-start I/O: a journal failure must not orphan a live loop.
    await this.persist(snapshot);
    return {
      commandId: `start:${spec.assignmentId}`,
      assignmentId: spec.assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
      state: 'running',
      session: snapshot.session,
    };
  }
  async observe(assignmentId: string, _placement: WorkerPlacement): Promise<WorkerObservation> {
    // The Host can poll while startup is awaiting native resources, before its first
    // journal or handle exists. This process still owns that start; it is not a
    // restarted/missing execution and must not trigger an interrupted recovery.
    const pending = this.starting.has(assignmentId);
    const snapshot = pending ? this.snapshots.get(assignmentId) : await this.load(assignmentId);
    if (snapshot?.pendingNativeReports?.length) await this.flushNativeReports(snapshot);
    if (snapshot) {
      const observed: WorkerObservation = {
        assignmentId,
        sessionStatus: snapshot.sessionStatus,
        workspace: snapshot.workspace,
        workspaceFiles: snapshot.workspace && snapshot.workspaceFiles?.slice(),
        state: snapshot.state,
        session: snapshot.session,
        events: [...snapshot.events],
        activity: snapshot.activity?.slice(),
        report: snapshot.report,
        nativeEffects: nativeObservations(snapshot.nativeEffects),
        // The Host polls the active Assignment. A newly recovered proof can belong to
        // an older, already settled Assignment; its original binding travels with it.
        inputs: [
          ...(snapshot.inputReceipts ?? []),
          ...(snapshot.contextInputReceipts ?? []).filter(
            (receipt) =>
              !snapshot.spec.retainedReads?.some((known) => known.id === receipt.id && known.stage === receipt.stage),
          ),
        ],
        observedAt: new Date().toISOString(),
      };
      // A polling Host can overlap report(). Only expose submissions that reached the local journal.
      if (observed.events.some((event) => event.report?.readyReported)) await this.writes.get(assignmentId);
      observed.work = await this.work?.observations(assignmentId) ?? [];
      return observed;
    }
    return {
      assignmentId,
      state: pending ? 'starting' : 'interrupted',
      events: [],
      observedAt: new Date().toISOString(),
    };
  }
  async deliverInput(
    assignmentId: string,
    _placement: WorkerPlacement,
    input: ExecutionInput,
  ): Promise<ControlReceipt> {
    const opening = this.starting.get(assignmentId);
    if (opening) await opening.promise;
    const live = this.live.get(assignmentId);
    const snapshot = await this.load(assignmentId);
    const known = snapshot?.inputRecords?.find((value) => value.id === input.id);
    if (known && JSON.stringify(known) !== JSON.stringify(input))
      throw new Error('Input identity conflicts with its supplied routing payload');
    const priorRead = snapshot?.inputReceipts?.find(value => value.inputId === input.id && value.stage !== 'queued');
    const delivered = (delivery?: InputConsumptionReceipt['delivery']): ControlReceipt => ({
      commandId: `input:${assignmentId}:${input.id}`,
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
      delivery,
    });
    if (priorRead) return delivered(priorRead.delivery);
    if (snapshot?.session && input.role !== 'reference' && (
      snapshot.state === 'result' ||
      (snapshot.state === 'paused' && snapshot.report?.issue?.origin === 'worker_material')
    )) {
      await live?.completion;
      await this.assertActive(snapshot.spec);
      const spec = {
        ...snapshot.spec,
        session: snapshot.session,
        inputs: [input],
        retainedReads: undefined,
        recovery: undefined,
        pendingWorkResults: undefined,
        sessionHasMemory: !!(snapshot.spec.sessionHasMemory || snapshot.spec.memory.length),
      };
      await this.launch(spec, input);
      const resumed = await this.load(assignmentId);
      if (!resumed?.inputRecords?.some(value => value.id === input.id))
        return this.deliverInput(assignmentId, _placement, input);
      return delivered(resumed.inputReceipts?.find(value => value.inputId === input.id)?.delivery);
    }
    if (
      !live ||
      !snapshot ||
      live.pause ||
      live.stopRequested ||
      !['starting', 'running'].includes(snapshot.state)
    )
      return {
        commandId: `input:${assignmentId}:${input.id}`,
        assignmentId,
        stage: 'unsupported',
        scope: 'local_assignment',
        detail: retainInputForNextAssignment,
      };
    await this.assertActive(snapshot.spec);
    if (snapshot.inputs.includes(input.id))
      return {
        commandId: `input:${assignmentId}:${input.id}`,
        assignmentId,
        stage: 'delivered',
        scope: 'local_assignment',
        detail: 'Previously queued input',
        delivery: snapshot.inputReceipts?.find((value) => value.inputId === input.id)?.delivery,
      };
    if (!known) {
      snapshot.inputRecords = [...(snapshot.inputRecords ?? snapshot.spec.inputs), { ...input }];
      await this.persist(snapshot);
    }
    if (!live.handle.deliverInput && (input.role === 'reference' || input.deliveryIntent?.timing === 'steer'))
      return {
        commandId: `input:${assignmentId}:${input.id}`,
        assignmentId,
        stage: 'unsupported',
        scope: 'local_assignment',
        detail: `Unsupported input delivery mode: ${resolveInputDelivery(input.role ?? 'work', input.deliveryIntent).timing}`,
      };
    let receipt:
      | Awaited<ReturnType<NonNullable<WorkerHandle['deliverInput']>>>
      | Awaited<ReturnType<WorkerHandle['addInput']>>;
    try {
      receipt = live.handle.deliverInput
        ? await live.handle.deliverInput(input)
        : await live.handle.addInput(input.text);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'INPUT_DELIVERY_SETTLED' && input.role !== 'reference' && !live.stopRequested) {
        await live.completion;
        if (snapshot.state === 'result' || snapshot.report?.issue?.origin === 'worker_material')
          return this.deliverInput(assignmentId, _placement, input);
      }
      if (code === 'INPUT_DELIVERY_SETTLED' || code === 'UNSUPPORTED_INPUT_DELIVERY')
        return {
          commandId: `input:${assignmentId}:${input.id}`,
          assignmentId,
          stage: 'unsupported',
          scope: 'local_assignment',
          detail:
            code === 'INPUT_DELIVERY_SETTLED'
              ? retainInputForNextAssignment
              : `Unsupported input delivery mode: ${resolveInputDelivery(input.role ?? 'work', input.deliveryIntent).timing}`,
        };
      throw error;
    }
    snapshot.inputs.push(input.id);
    this.event(snapshot, 'input_received', {
      inputId: input.id,
      text: `Native input ${'stage' in receipt ? receipt.stage : receipt.delivery}`,
    });
    await this.persist(snapshot);
    return {
      commandId: `input:${assignmentId}:${input.id}`,
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
      detail: 'stage' in receipt ? receipt.stage : receipt.delivery,
      ...('stage' in receipt && receipt.delivery ? { delivery: receipt.delivery } : {}),
    };
  }
  async requestStop(assignmentId: string, _placement: WorkerPlacement): Promise<ControlReceipt> {
    const live = this.live.get(assignmentId);
    const snapshot = await this.load(assignmentId);
    if (live) {
      live.stopRequested = true;
      live.stopOperation ??= (async () => {
        const stoppedWork = await this.work?.stopAssignment(assignmentId) ?? true;
        await live.handle.stop();
        return stoppedWork;
      })().catch((error) => {
        // Keep admission closed, but let a later stop retry the live native handle.
        live.stopOperation = undefined;
        throw error;
      });
      const stoppedWork = await live.stopOperation;
      await live.completion;
      return {
        commandId: `stop:${assignmentId}`,
        assignmentId,
        stage: stoppedWork ? 'confirmed' : 'accepted',
        scope: 'local_assignment',
        state: live.snapshot.state,
      };
    }
    const stoppedWork = await this.work?.stopAssignment(assignmentId) ?? true;
    if (snapshot && (hasUnknownNativeEffects(snapshot.nativeEffects) || !stoppedWork))
      return {
        commandId: `stop:${assignmentId}`,
        assignmentId,
        stage: 'accepted',
        scope: 'local_assignment',
        state: 'unknown',
        detail:
          'The original native process is not locally observed; its pending tool outcomes require reconciliation.',
      };
    if (snapshot && ['result', 'failed', 'stopped', 'paused', 'interrupted'].includes(snapshot.state))
      return {
        commandId: `stop:${assignmentId}`,
        assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
        state: snapshot.state,
      };
    return {
      commandId: `stop:${assignmentId}`,
      assignmentId,
      stage: 'accepted',
      scope: 'local_assignment',
      state: 'unknown',
      detail: 'No evidence that the original execution stopped',
    };
  }
  async detach(assignmentId: string, _placement: WorkerPlacement): Promise<ControlReceipt> {
    return {
      commandId: `detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
      detail: 'Detached observation only; no stop request sent',
    };
  }
  async pendingEffects(assignmentId: string, _placement: WorkerPlacement): Promise<boolean> {
    return (
      hasUnknownNativeEffects((await this.load(assignmentId))?.nativeEffects) ||
      (await this.work?.unsettled(assignmentId) ?? false)
    );
  }
  async controlWork(assignmentId: string, placement: WorkerPlacement, control: WorkerWorkControl) {
    const snapshot = await this.load(assignmentId);
    if (!snapshot || snapshot.spec.placement.nodeId !== placement.nodeId)
      throw new Error('Managed work Assignment is not bound to this node');
    try {
      if (!this.work) throw new Error('This Harness does not advertise managed subwork');
      const work = await this.work.control(snapshot.spec, control);
      return {
        commandId: `work-control:${assignmentId}:${control.workId}:${control.action}`,
        assignmentId,
        stage: 'confirmed' as const,
        scope: 'local_assignment' as const,
        work,
      };
    } catch (error) {
      if ((error as { code?: string }).code !== 'UNSUPPORTED_WORK_CONTROL') throw error;
      return {
        commandId: `work-control:${assignmentId}:${control.workId}:${control.action}`,
        assignmentId,
        stage: 'unsupported' as const,
        scope: 'local_assignment' as const,
        detail: error instanceof Error ? error.message : 'This native work control is unsupported',
      };
    }
  }
  async reconcileNativeTool(
    assignmentId: string,
    _placement: WorkerPlacement,
    toolCallId: string,
    disposition: 'completed' | 'not_executed',
  ): Promise<ControlReceipt> {
    if (this.live.has(assignmentId))
      throw new Error('Stop and reconcile the native process before resolving its effects');
    const snapshot = await this.load(assignmentId);
    const intent = snapshot?.nativeEffects?.find((item) => item.toolCallId === toolCallId);
    if (!snapshot || !intent) throw new Error('Native tool intent was not found');
    if (intent.state === 'result' && !intent.manualResolution)
      throw new Error('Native tool already has its execution result');
    if (intent.manualResolution && intent.manualResolution !== disposition)
      throw new Error('Native tool resolution conflicts with the recorded outcome');
    snapshot.nativeEffects = snapshot.nativeEffects!.map((item) =>
      item === intent
        ? {
            ...item,
            state: 'result',
            finishedAt: item.finishedAt ?? new Date().toISOString(),
            manualResolution: disposition,
          }
        : item,
    );
    if (snapshot.report) snapshot.report.nativeEffects = nativeObservations(snapshot.nativeEffects);
    await this.persist(snapshot);
    return {
      commandId: `native-reconcile:${assignmentId}:${toolCallId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
      detail: disposition,
      state: snapshot.state,
    };
  }
  async close(): Promise<void> {
    await Promise.all(
      [...this.live.values()].map((live) =>
        this.requestStop(live.snapshot.spec.assignmentId, live.snapshot.spec.placement),
      ),
    );
    await this.work?.close();
    await Promise.allSettled([...this.writes.values()]);
  }
}
