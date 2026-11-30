import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { RuntimeApi } from './api-contract.js';
import type { RuntimeConfig } from './config.js';
import {
  CoordinatorService,
  type CoordinatorDriver,
  type CoordinationProposal,
} from '../kernel/coordinator/index.js';
import { PiPersistentCoordinatorDriver } from './adapters/persistent-coordinator-model.js';
import { CoordinatorFlow } from './flows/coordinator.js';
import { WorkAgenda } from '../kernel/coordinator/agenda.js';
import { WorkAgendaFlow } from './flows/work-agenda.js';
import { KernelDatabase } from './storage/database.js';
import { acquireActivation } from './activation.js';
import { FULL_SIMPLIFICATION_VERSION, materializePiProfiles, upgradeKernelProtocol } from './upgrade.js';
import { acquireHostLease } from '../host/lease.js';
import { systemClock as clock, systemIds as ids } from './shared/system.js';
import type { Entity, AuthorizationScope, Principal, Repository } from '../kernel/shared/ports.js';
import { TaskService, TaskNotFoundError, type TaskRepositories } from '../kernel/tasks/index.js';
import { InformationService, type Information } from '../kernel/information/index.js';
import { DecisionService, type DecisionModel } from '../kernel/decision/index.js';
import { PolicyService, type PolicyAction, type WorkRelationship } from '../kernel/policy/index.js';
import { OperationRunner, PermanentOperationError } from '../kernel/operations/index.js';
import {
  ExecutionService,
  type ExecutionFact,
  type WorkerBridge,
  type ExecutionArtifact,
  type WorkerGateway,
  type AssignmentExecutionSpec,
  type ExecutionNode,
} from '../kernel/execution/index.js';
import {
  createMemoryServices,
  type MemoryRepositories,
  type MemoryCorePort,
} from '../kernel/memory/index.js';
import { TencentGenerationAdapter } from './adapters/memory/tencent.js';
import { ArtifactStore } from './adapters/artifacts.js';
import { WorkspaceService } from '../kernel/workspaces/index.js';
import { WorkspaceFlow } from './flows/workspaces.js';
import { readWorkerStatus } from './flows/worker-status.js';
import { WorkspaceChat, type WorkspaceReply } from './flows/workspace-chat.js';
import { WorkspaceNodeBroker } from './workspace-node.js';
import { WorkspaceDeviceFiles, parseWorkspaceGrants } from './workspace-node-files.js';
import { WorkspaceMutationJournal } from './workspace-mutation-journal.js';
import { WorkspaceSyncStore } from './workspace-sync-store.js';
import { WorkspaceSyncFlow, type SyncControl } from './flows/workspace-sync.js';
import { WorkspaceSyncDevice,runWorkspaceSync } from './node/workspace-sync.js';
import { SourceEvidenceStore } from './adapters/sources.js';
import { ContextConnector } from './adapters/context.js';
import { PiModelPorts } from './adapters/models.js';
import { WorkerDirectory, availableWorkerHarnesses, workerNodeAdvertisement } from './worker-directory.js';
import { WorkerDiscovery, WorkerPresetService, workerPresetFitsNode } from './worker-catalog.js';
import { TaskWorkerSelection } from './task-worker-selection.js';
import { WorkerDispatchPreferenceStore } from './worker-dispatch-preferences.js';
import { nativeWorkerHarnesses, type WorkerPresetSnapshot } from '../kernel/shared/worker-preset.js';
import { createNativeGateways } from './adapters/execution/native-gateways.js';
import { HostModelSettings } from './model-settings.js';
import { RouterAgentManagement } from './router-agent-management.js';
import {
  CompositeWorkerGateway,
  NodeControlBroker,
  type NodeCommand,
  type NodeControlRecord,
  type NodeHeartbeat,
  type NodeBridgeRequest,
} from './adapters/execution/node-broker.js';
import { ExternalWorkerGateway, RoutedWorkerGateway } from './adapters/execution/external-gateway.js';
import { communicationPersistence } from './adapters/communication/persistence.js';
import { DirectImRoutes, isDirectPeer } from './adapters/communication/direct-im.js';
import { directChannels } from './adapters/communication/direct-channels.js';
import { CommunicationService } from '../communication/index.js';
import { InformationFlow, ConnectorContextReader } from './flows/information.js';
import { RuntimeMemoryFlow } from './flows/memory.js';
import { RuntimeExecutionFlow, type ExecutionInboxRecord } from './flows/execution.js';
import { CommunicationFlow, type CommunicationFlowOptions, type DeliveryEnvelope } from './flows/communication.js';
import { ObservationFlow } from './flows/observations.js';
import { ModelBoundary, ModelContextStaleError } from './flows/model-boundary.js';
import { NativeAgentFlow } from './flows/native-agent.js';
import { RuntimeTaskHistoryReader } from './flows/task-history.js';
import { FeedbackService, type FeedbackNotice } from '../kernel/feedback/index.js';
import { FeedbackFlow, feedbackPublishAt } from './flows/feedback.js';
import {
  loadPiAgentProfiles,
  loadDshAgentProfiles,
} from './profiles.js';

interface Credential extends Entity {
  tokenHash: string;
  outgoingToken?: string;
  nodeRegistration?: Pick<ExecutionNode, 'roles' | 'harnesses' | 'resources'>;
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const tokenMatches = (hash: string, token: string) =>
  timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(digest(token), 'hex'));
export interface RuntimeOverrides {
  reviewReply?: CommunicationFlowOptions['reviewReply'];
  coordinatorDriver?: CoordinatorDriver;
  coordination?: (input: unknown) => Promise<CoordinationProposal>;
  decision?: DecisionModel;
  worker?: (bridge: WorkerBridge) => WorkerGateway;
  memoryCore?: MemoryCorePort;
}

/** Composition root binds domains to infrastructure. Business flows live in their own modules. */
export async function createRuntime(config: RuntimeConfig, overrides: RuntimeOverrides = {}) {
  const workspaceGrants = parseWorkspaceGrants(config.workspaceRoots);
  await using storage = new AsyncDisposableStack();
  await using workers = new AsyncDisposableStack();
  const hostWorkerEnabled = config.hostWorkerEnabled !== false;
  const profileFile =
    config.piProfilesFile ??
    (existsSync(join(config.dataDir, 'pi-profiles.json'))
      ? join(config.dataDir, 'pi-profiles.json')
      : undefined);
  let agentProfiles = await loadPiAgentProfiles({
    dataDir: config.dataDir,
    file: profileFile,
    defaultId: config.piProfileId,
    agentDir: config.piAgentDir,
    workspaceDir: config.piWorkspaceDir,
  });
  const defaultHarness = config.defaultHarness ?? 'pi';
  const dshProfiles = config.dshEnabled
    ? await loadDshAgentProfiles({
        dataDir: config.dataDir,
        file: config.dshProfilesFile,
        defaultId: config.dshProfileId,
        home: config.dshHome,
        workspaceDir: config.dshWorkspaceDir,
        nativeProfile: config.dshNativeProfile,
      })
    : undefined;
  await mkdir(config.dataDir, { recursive: true });
  await mkdir(config.readRoot, { recursive: true });
  await mkdir(config.artifactRoot, { recursive: true });
  storage.defer(await acquireActivation(config.activationRoot, config.agentId));
  storage.defer(await acquireHostLease(config.dataDir));
  const db = new KernelDatabase(join(config.dataDir, 'kernel.sqlite'));
  storage.defer(() => db.close());
  const identity = { agentId: config.agentId, ownerId: config.ownerId };
  const hostModels = new HostModelSettings({ provider: config.provider, model: config.model }, config.dataDir);
  const routerModel = () => hostModels.router();
  function deviceModelHint(command: NodeCommand): NodeCommand {
    const harness = command.payload.spec?.placement.harness;
    if (command.kind === 'start' && (harness === 'pi' || harness === 'dsh') &&
        hostModels.worker({nodeId: command.nodeId, harness})) return {...command, useDeviceModel: true};
    return command;
  }
  const owner: Principal = { id: config.ownerId, kind: 'owner', verified: true };
  const metadata = db.repository<Entity>('metadata');
  const directory = new WorkerDirectory(db.repository('metadata'));
  const presets = new WorkerPresetService(db.repository<WorkerPresetSnapshot>('worker_presets'), db);
  const dispatchPreferences = new WorkerDispatchPreferenceStore(db.repository('metadata'), defaultHarness);
  const getWorkerDispatchPreferences = () => dispatchPreferences.get();
  const existing = metadata.get('identity') as (Entity & typeof identity) | undefined;
  if (existing && (existing.agentId !== identity.agentId || existing.ownerId !== identity.ownerId)) {
    throw new Error('Fresh kernel database is bound to another identity');
  }
  if (!metadata.get(FULL_SIMPLIFICATION_VERSION)) {
    agentProfiles = await materializePiProfiles({
      dataDir: config.dataDir,
      file: profileFile,
      profiles: agentProfiles,
      previousInstallation: !!existing,
    });
  }
  metadata.save({ id: 'identity', ...identity } as Entity);
  const peers = db.repository<Credential>('peer_credentials');
  const nodeCredentials = db.repository<Credential>('node_credentials');
  let feedbackFlow: FeedbackFlow | undefined;
  let operations: OperationRunner;
  const feedback = new FeedbackService({
    incidents: db.repository('feedback_incidents'),
    notices: db.repository('feedback_notices'),
    uow: db,
    clock,
    ids,
    onNotice: (notice) =>
      operations.enqueue('feedback.publish', { noticeId: notice.id }, `feedback:${notice.id}`, feedbackPublishAt(notice)),
  });
  operations = new OperationRunner({
    operations: db.repository('operations'),
    uow: db,
    clock,
    ids,
    serialKey: (operation) => {
      if (operation.kind === 'communication.deliver') return `disclosure:${operation.payload.disclosureId}`;
      if ('taskId' in operation.payload) return `task:${operation.payload.taskId}`;
      return operation.effectKey;
    },
    onStateChange: (operation, transition) => feedbackFlow?.operationChanged(operation, transition),
  });
  const policy = new PolicyService({ identity, rules: db.repository('policies'), settings: db.repository('metadata'), clock });
  const informationRecords = db.repository<Information>('information');
  const workRelationship = (principal: Principal, informationId: string): WorkRelationship | undefined =>
    communicationFlow.workRelationship(principal, informationId);
  const artifacts = new ArtifactStore(config.artifactRoot, db.repository('artifacts'), ids);
  const sources = new SourceEvidenceStore(db.repository('source_evidence'));
  const connector = new ContextConnector(
    config.readRoot,
    config.httpOrigins,
    (scope, resource) => policy.readDecision(scope, resource).outcome === 'allow',
  );
  const context = new ConnectorContextReader(connector, identity, (document, resource) =>
    metadata.save({ id: `context-read:${ids.next()}`, resource, sourceRef: document.sourceRef } as Entity),
  );
  let coordinatorFlow: CoordinatorFlow;
  const coordinator: CoordinatorService = new CoordinatorService({
    prepareContext: (session, turn) => coordinatorFlow.prepareContext(session, turn),
    sessions: db.repository('coordinator_sessions'),
    turns: db.repository('coordinator_turns'),
    events: db.repository('coordinator_events'),
    actions: db.repository('coordinator_actions'),
    uow: db,
    clock,
    ids,
    driver:
      overrides.coordinatorDriver ??
      (overrides.decision
        ? undefined
        : new PiPersistentCoordinatorDriver(config, (value) =>
            metadata.save({ id: `usage:${randomUUID()}`, value } as Entity),
          { resolveModel: routerModel })),
  });
  const models = new PiModelPorts(
    config,
    ids,
    (value) => metadata.save({ id: `usage:${randomUUID()}`, value } as Entity),
    coordinator.enabled
      ? {
          coordinator,
          scopeKey: (info) => coordinatorFlow.scopeKey(info),
          fingerprint: (info) => coordinatorFlow.fingerprint(info),
        }
      : undefined,
    routerModel,
  );
  const taskRepos: TaskRepositories = {
    tasks: db.repository('tasks'),
    inputs: db.repository('inputs'),
    assignments: db.repository('assignments'),
    decisions: db.repository('decisions'),
    followups: db.repository('followups'),
    dependencies: db.repository('dependencies'),
    assessments: db.repository('acceptances'),
    reports: db.repository('reports'),
  };
  const tasks: TaskService = new TaskService({
    workRelationship,
    feedback,
    onReport: (report) => coordinatorFlow?.capture(report),
    onWorkFact:(taskId,key) => agenda.capture(taskId,key),
    artifactReplyDelivered: (taskId, result, notificationId) =>
      communicationFlow.artifactReplyDelivered(taskId, result, notificationId),
    defaultHarness,
    repos: taskRepos,
    uow: db,
    clock,
    ids,
    identity,
    operations,
    policy,
  });
  const events = db.repository<ExecutionInboxRecord>('runtime_events');
  let execution: ExecutionService;
  let memoryFlow: RuntimeMemoryFlow;
  let modelBoundary: ModelBoundary;
  let communicationFlow: CommunicationFlow;
  let nativeFlow: NativeAgentFlow;
  const readAllowed = (spec: AssignmentExecutionSpec, authorization: AuthorizationScope) =>
    policy.executionReadAllowed(authorization, [
      ...spec.authorization.readResources.flatMap((resource) =>
        resource === 'input' ? ['files:inbox'] : [],
      ),
      ...spec.authorization.httpOrigins.map((origin) => `http:${origin}`),
    ]);
  const active = (spec: AssignmentExecutionSpec) => modelBoundary.active(spec);
  const bridge: WorkerBridge = {
    handbackInput: (spec, input) => executionFlow.handbackInput(spec, input),
    recordWork: async (spec, work) => {
      const task = tasks.get(spec.taskId);
      if (work.state === 'active' && (!active(spec) || task.currentAssignmentId !== work.assignmentId))
        throw new Error('A stale execution cannot register new active work');
      execution.recordWork(spec.assignmentId, work);
    },
    beforeNativeTool: async (spec, call) => {
      if (!active(spec)) throw new ModelContextStaleError('Native tool execution is no longer active');
      nativeFlow.beforeTool(spec, call);
    },
    afterNativeTool: async (spec, call, result) => nativeFlow.afterTool(spec, call, result),
    requestNativeUi: async (spec, request) => {
      if (!active(spec)) throw new ModelContextStaleError('Native interaction is no longer active');
      return nativeFlow.requestUi(spec, request);
    },
    beforeModelRequest: async (spec) => modelBoundary.admit(spec),
    checkActive: async (spec) => active(spec),
    requestMemory: (spec, query, purpose, recipient) =>
      memoryFlow.workerRecall(spec, query, purpose, recipient),
    readArtifact: (spec, id) => memoryFlow.readArtifactForWorker(spec, id, artifacts, active),
    readArtifactBytes: (spec, id) => memoryFlow.readArtifactBytesForWorker(spec, id, artifacts, active),
    proposeLearning: async (spec, input) => {
      if (!active(spec)) throw new Error('Stale Worker learning request');
      const candidate = memoryFlow.suggestWorker(spec, input);
      return { id: candidate.id, state: candidate.state };
    },
    delegate: async (spec, input) => {
      if (!active(spec)) throw new Error('Stale Worker collaboration request');
      const dependency = tasks.delegateRequest(
        spec.taskId,
        { id: spec.workerId, kind: 'agent', verified: true },
        { ...input, refs: input.sourceRefs.map((id) => ({ id, kind: 'source' })) },
      );
      return { id: dependency.id, state: dependency.state };
    },
    executeTool: async (spec, input) => {
      if (!active(spec)) throw new Error('Stale Worker tool request');
      return broker.executeTool(spec, input);
    },
  };
  const canonicalArtifact = async (artifact: ExecutionArtifact, content?: Uint8Array): Promise<ExecutionArtifact> => {
    if (!content && typeof artifact.text !== 'string')
      throw new Error('Artifact upload needs independently readable content');
    const byteLength = content?.byteLength ?? Buffer.byteLength(artifact.text!);
    if (artifact.bytes !== undefined && artifact.bytes !== byteLength) throw new Error('Invalid artifact transfer size');
    const ref = content
      ? await artifacts.putBytes(artifact.taskId, artifact.assignmentId, artifact.name, content, artifact.mediaType, artifact.contentHash)
      : await artifacts.put(artifact.taskId, artifact.assignmentId, artifact.name, artifact.text!, artifact.contentHash);
    return {
      id: ref.id,
      taskId: ref.taskId,
      assignmentId: ref.assignmentId,
      name: ref.name,
      mediaType: ref.mediaType,
      locator: ref.location,
      contentHash: ref.contentHash,
      bytes: ref.bytes,
    };
  };
  const workspaceNodes = new WorkspaceNodeBroker();
  const workspaceFiles = new WorkspaceDeviceFiles(config.dataDir, workspaceGrants,
    [...Object.values(agentProfiles), ...Object.values(dshProfiles ?? {})].flatMap(p => p.workspaceDir ? [p.workspaceDir] : []));
  const workspaceJournal = new WorkspaceMutationJournal(config.dataDir);
  storage.defer(() => workspaceJournal.close());
  const workspaceCatalog = new WorkspaceService({workspaces:db.repository('workspaces'),evidence:db.repository('workspace_file_evidence'),ids,clock});
  const workspaceReplies = db.repository<WorkspaceReply>('workspace_replies');
  const syncStore=new WorkspaceSyncStore(config.dataDir);
  storage.defer(() => syncStore.close());
  const workspaceSync:WorkspaceSyncFlow=new WorkspaceSyncFlow(syncStore,db.repository<SyncControl>('workspace_sync_controls'),{
    exists:id=>id===config.nodeId || execution.listNodes().some(node=>node.id===id && !node.id.startsWith('peer:')),
    online:id=>id===config.nodeId || workspaceNodes.status(id)==='online',
    busy:workspace=>workspaceFlow.busy(workspace),
    cancelTaskMoves:(workspaceId,targetNodeId)=>{
      for (const assignmentId of workspaceFlow.pendingTransfers(workspaceId,targetNodeId))
        execution.finishWorkspaceHandoff(assignmentId,targetNodeId);
    },
  });
  const workspaceFlow:WorkspaceFlow = new WorkspaceFlow({nodeId:config.nodeId,catalog:workspaceCatalog,local:workspaceFiles,sync:workspaceSync,
    remote:workspaceNodes,journal:workspaceJournal,executions: taskId => execution.listExecutions(taskId)});
  const nativeHarnesses = createNativeGateways({
    resolveWorkspaceRoot: selected => workspaceFiles.resolveNativeRoot({rootPath:selected.rootPath!,access:selected.access}),
    onActivity: db.transcript.capture,
    nodeId: config.nodeId,
    dataDir: config.dataDir,
    resources: { input: config.readRoot, artifacts: config.artifactRoot },
    artifactRoot: join(config.dataDir, 'native-artifacts'),
    modelProfiles: { default: {} },
    workerModel: harness => hostModels.worker({nodeId: config.nodeId, harness}),
    agentProfiles,
    dshProfiles,
    codex: config.codexEnabled ? {binary: config.codexBinary} : undefined,
    claude: config.claudeEnabled ? {binary: config.claudeBinary} : undefined,
    bridge,
    onArtifact: canonicalArtifact,
  });
  workers.defer(() => nativeHarnesses.close());
  const broker = new NodeControlBroker({
    feedback,
    records: db.repository<NodeControlRecord>('node_commands'),
    uow: db,
    clock,
    ids,
    bridge,
    executionSpec: (assignmentId) => execution.executionForAssignment(assignmentId)?.spec,
    recoverMissingSession: (assignmentId) =>
      execution.recoverMissingSession(assignmentId, (spec) => executionFlow.prepareSessionRecovery(spec)),
    onArtifact: (_spec, artifact, content) => canonicalArtifact(artifact, content),
  });
  const external = new ExternalWorkerGateway({
    records: db.repository('external_worker_journal'),
    assignments: db.repository('external_assignments'),
    operations: db.repository('external_operations'),
    uow: db,
    send: (spec, payload) => communicationFlow.sendExternal(spec, payload),
    syncInputDeliveries: () => communicationFlow.syncReceipts(),
  });
  const gateway = new RoutedWorkerGateway(
    new CompositeWorkerGateway(config.nodeId, overrides.worker?.(bridge) ?? nativeHarnesses, broker),
    external,
  );
  const pendingWorkspaceBindings = new Set<string>();
  function recordWorkspaceBinding(id: string) {
    const key = 'workspace-binding:' + id;
    try {
      const record = execution.executionForAssignment(id);
      if (record?.workspace) workspaceFlow.confirmed(record);
      if (pendingWorkspaceBindings.delete(id))
        feedback.resolve('runtime:' + key, '派工的工作区已重新核对。');
    } catch (error) {
      pendingWorkspaceBindings.add(id);
      reportPumpFailure(key, error);
    }
  }
  execution = new ExecutionService({
    feedback,
    executions: db.assignmentExecutions(),
    sessions: db.repository('sessions'),
    nodes: db.repository('nodes'),
    uow: db,
    clock,
    ids,
    gateway,
    concurrency: config.concurrency,
    onWorkspaceConfirmed: recordWorkspaceBinding,
    onFact: (fact) => {
      if (!events.get(fact.id)) events.save({ id: fact.id, fact, state: 'pending' });
    },
  });
  type NativeReconciliationRecord = Entity & {
    kind: 'native_reconciliation';
    taskId: string;
    assignmentId: string;
    toolCallId: string;
    disposition: 'completed' | 'not_executed';
    summary?: string;
  };
  const nativeReconciliationId = (assignmentId: string, toolCallId: string) =>
    `native-reconciliation:${digest(JSON.stringify([assignmentId, toolCallId]))}`;
  function recordNativeConclusion(assignmentId: string, toolCallId: string) {
    const record = metadata.get(nativeReconciliationId(assignmentId, toolCallId)) as
      NativeReconciliationRecord | undefined;
    if (!record || record.kind !== 'native_reconciliation') return;
    tasks.recordExecutionReconciliation(
      record.taskId,
      owner,
      `native-effect:${assignmentId}:${toolCallId}`,
      `Owner reconciled native action ${toolCallId} in Assignment ${assignmentId}: ${record.disposition}.` +
        (record.summary ? ` ${record.summary}` : ''),
    );
  }
  async function refreshNodeFacts(nodeId: string, input: NodeHeartbeat) {
    const assignmentIds = new Set([
      ...(input.observations ?? []).map((item) => item.assignmentId),
      ...(input.receipts ?? []).map((item) => item.assignmentId),
    ]);
    for (const assignmentId of assignmentIds) {
      const dispatchExecution = execution
        .listExecutions()
        .find(
          (dispatchExecution) =>
            dispatchExecution.id === assignmentId && dispatchExecution.placement.nodeId === nodeId,
        );
      if (dispatchExecution)
        execution.applyObservation(
          dispatchExecution.id,
          await broker.observe(dispatchExecution.id, dispatchExecution.placement),
        );
    }
    for (const receipt of input.receipts ?? []) {
      if (receipt.stage !== 'confirmed' || receipt.error) continue;
      const command = broker.listCommands(nodeId).find((command) => command.id === receipt.commandId);
      if (command?.kind === 'native_reconcile' && command.payload.reconciliation)
        recordNativeConclusion(command.assignmentId, command.payload.reconciliation.toolCallId);
    }
  }
  const bootId = ids.next();
  const enabledHarnesses = nativeWorkerHarnesses.filter((name) => nativeHarnesses.harnesses().includes(name));
  const discovery = new WorkerDiscovery({
    enabled: enabledHarnesses,
    dataDir: config.dataDir,
    piAgentDir: agentProfiles[config.piProfileId]?.agentDir,
    codexBinary: config.codexBinary,
    claudeBinary: config.claudeBinary,
  });
  const catalogNodes = () => execution.listNodes().map(node => {
    const { pending, entries } = directory.read(node.id);
    return {
      ...node,
      online: execution.online(node.id),
      refreshPending: pending,
      workerCatalog: entries.map(entry => {
        if (!entry.enabled || (entry.harness !== 'pi' && entry.harness !== 'dsh')) return entry;
        const models = hostModels.workerCatalog({nodeId: node.id, harness: entry.harness});
        return models ? {...entry, models, modelsStatus: 'available' as const} : entry;
      }),
    };
  });
  const registerLocal = () => {
    const harnesses = availableWorkerHarnesses(enabledHarnesses, discovery.snapshot());
    execution.registerNode({
      id: config.nodeId,
      roles: ['tools', 'harness'],
      ...workerNodeAdvertisement(config.nodeId, nativeHarnesses, harnesses, {
        pi: agentProfiles,
        dsh: dshProfiles,
      }),
      resources: ['input', 'artifacts'],
      lastSeenAt: clock.now(),
      bootId,
    });
  };
  if (hostWorkerEnabled) registerLocal();
  else execution.withdrawNode(config.nodeId);
  const modelSettings = {
    view: () => hostModels.view(),
    selection: (target?: Parameters<HostModelSettings['selection']>[0]) => hostModels.selection(target),
    save: (update: Parameters<HostModelSettings['save']>[0], target?: Parameters<HostModelSettings['save']>[1]) => {
      if (target && update.selection && !execution.listNodes().some(node =>
        node.id === target.nodeId && node.roles.includes('harness') && node.harnesses.includes(target.harness)))
        throw Object.assign(new Error('该执行设备未启用所选 Agent。'), { statusCode: 400 });
      hostModels.save(update, target);
    },
  };
  const saveWorkerPreset = (input: Parameters<WorkerPresetService['save']>[0]) => presets.save(input, catalogNodes());
  const saveWorkerDispatchPreferences = (input: unknown) => dispatchPreferences.save(input, execution.listNodes());
  const refreshWorkerCatalog = (nodeId: string) => {
    const node = execution.listNodes().find(node => node.id === nodeId);
    if (!node?.roles.includes('harness')) throw Object.assign(new Error('Unknown Worker execution node'), { statusCode: 404 });
    if (nodeId !== config.nodeId) return { pending: true as const, requestId: directory.request(nodeId, ids.next()) };
    return discovery.refresh().then(entries => {
      if (!closed) { directory.update(nodeId, entries); registerLocal(); }
      return { nodeId, workerCatalog: entries };
    });
  };
  const agentManagement = new RouterAgentManagement({
    nodes: catalogNodes, presets: () => presets.list(), preferences: getWorkerDispatchPreferences,
    models: modelSettings, savePreset: saveWorkerPreset, savePreferences: saveWorkerDispatchPreferences, refresh: refreshWorkerCatalog,
  }, db.repository('metadata'), db);
  const ownerPreset = (principal: Principal, workspaceNodeId?: string, profileRevision?: string) =>
    principal.verified && principal.kind === 'owner' && principal.id === identity.ownerId
      ? presets.defaultForOwner(workspaceNodeId ? {
          node: catalogNodes().find(node => node.id === workspaceNodeId), profileRevision,
        } : undefined)
      : undefined;
  const defaultProfileId = (harness: WorkerPresetSnapshot['harness']) =>
    harness === 'pi' ? config.piProfileId : harness === 'dsh' ? config.dshProfileId ?? 'default' : 'default';
  const workerSelection = new TaskWorkerSelection({
    preferences: getWorkerDispatchPreferences,
    hasSavedPreferences: () => dispatchPreferences.hasSaved(),
    ownerPreset,
    profileId: defaultProfileId,
    profile: (harness, profileId, nodeId) => execution.workerProfile(harness, profileId, nodeId),
    getPreset: id => presets.get(id),
    supportsPreset: (preset, nodeId) => catalogNodes().some(node =>
      (!nodeId || node.id === nodeId) && workerPresetFitsNode(preset, node)),
    isAgentPeer: id => communication.listPeers().some(peer => peer.id === id && peer.kind === 'agent'),
  });
  function authorization(principal: Principal, audience: string[] = []): AuthorizationScope {
    const preset = ownerPreset(principal);
    const harness = preset?.harness ?? defaultHarness;
    const profileId = preset?.agentProfileId ?? defaultProfileId(harness);
    const descriptor = execution.workerProfile(harness, profileId, preset?.nodeId);
    return policy.defaultAuthorization({
      id: ids.next(),
      principal,
      audience,
      httpOrigins: config.httpOrigins,
      allowedNodes: execution
        .listNodes()
        .filter((n) => !n.id.startsWith('peer:'))
        .map((n) => n.id),
      nativeProfile: {
        ...(harness !== 'pi' ? { harness } : {}),
        profileId,
        revision: descriptor?.revision ?? '1',
      },
    });
  }
  const memoryRepos: MemoryRepositories = {
    facts: db.repository('memory_facts'),
    versions: db.repository('memory_versions'),
    candidates: db.repository('learning_candidates'),
    deliveries: db.repository('memory_deliveries'),
    disclosures: db.repository('disclosures'),
    generations: db.repository('projection_generations'),
    projections: db.repository('memory_projections'),
    invalidations: db.repository('memory_invalidations'),
    state: db.repository('memory_state'),
  };
  const core =
    overrides.memoryCore ??
    (config.memoryUrl
      ? new TencentGenerationAdapter({
          baseUrl: config.memoryUrl,
          apiKey: config.memoryToken,
          serviceId: config.memoryServiceId,
          ownerId: config.ownerId,
          logicalAgentId: config.agentId,
        })
      : undefined);
  const memory = createMemoryServices(
    { repositories: memoryRepos, uow: db, identity, clock, ids, hash: digest, core, feedback },
    {
      authorizeRecall: (request) => memoryFlow.recallAuthorization(request),
      authorizeDisclosure: (taskId, assignmentId, recipients, _purpose, ownerApprovedPlan) =>
        memoryFlow.disclosureAuthorization(taskId, assignmentId, recipients, ownerApprovedPlan),
    },
  );
  function filterAuthorization(
    scope: AuthorizationScope,
    context: 'retention' | 'recall',
  ): AuthorizationScope {
    return context === 'retention'
      ? { ...scope, allowRetention: scope.allowRetention && policy.retention(scope).outcome === 'allow' }
      : {
          ...scope,
          allowMemory: scope.allowMemory && policy.readDecision(scope, 'memory').outcome === 'allow',
        };
  }
  memoryFlow = new RuntimeMemoryFlow({
    feedback,
    services: memory,
    information: informationRecords,
    tasks,
    execution,
    policy,
    identity,
    clock,
    ids,
    uow: db,
    metadata,
    operations,
    ownerAuthorization: () => authorization(owner),
    authorizationFilter: filterAuthorization,
    onRouterContextInvalidated: (taskId, deliveryIds) => {
      coordinator.enqueue({
        eventKey: `memory-context:${taskId}:${digest(JSON.stringify([...deliveryIds].sort()))}`,
        kind: 'memory_context_changed',
        taskId,
      });
    },
  });
  modelBoundary = new ModelBoundary({
    tasks,
    execution,
    uow: db,
    currentMemory: (id) => memory.knowledge.get(id),
    contextAuthorized: (assignmentId) => memoryFlow.isAssignmentContextAuthorized(assignmentId),
    executionAllowed: readAllowed,
  });
  nativeFlow = new NativeAgentFlow({
    tasks,
    execution,
    q: memory.coordinator,
    isOwnerWorkInput: input => {
      const source = informationRecords.get(input.informationId);
      return !!source && input.actorId === source.actorId && workRelationship(source.principal, source.id) === 'owner';
    },
    permissionPolicies: () => policy.listRules(),
    reviewPermission: (key, context, request) => coordinatorFlow.reviewNativePermission(key, context, request),
    metadata,
    uow: db,
    identity,
    clock,
    ids,
  });
  const historyActivity = (taskId: string) =>
    execution
      .listExecutions(taskId)
      .slice(-2)
      .flatMap((dispatch) =>
        (dispatch.activity ?? []).slice(-12).map((item) => ({
          kind: 'activity' as const,
          id: dispatch.id + ':activity:' + item.sequence,
          at: item.at,
          text: [dispatch.placement.harness, item.type, item.toolName, item.text].filter(Boolean).join(' '),
        })),
      );
  const decisions = new DecisionService({
    clock,
    canScheduleRecurring: info => communicationFlow.calendarSourceCurrent(info.id),
    workRelationship,
    taskIntake: (principal, relationship) => policy.requestTask(principal, relationship).outcome,
    model: overrides.decision ?? models.decision,
    readWorkerStatus: filter => readWorkerStatus(execution, tasks, filter),
    ownerAgentManagement: () => agentManagement.forTurn(),
    ownerAgenda: goal => agenda.ownerAccess(goal),
    context,
    memory: { recall: (input) => memoryFlow.routerRecall(input) },
    identity,
    ids,
    taskHistory: {
      query: (input) =>
        new RuntimeTaskHistoryReader({
          tasks,
          information,
          identity,
          clock,
          ids,
          activity: historyActivity,
        }).query(input),
      readHistory: (input) =>
        new RuntimeTaskHistoryReader({
          tasks,
          information,
          identity,
          clock,
          ids,
          activity: historyActivity,
        }).readHistory(input),
    },
    executionBusy: (taskId) => {
      const executions = execution.listExecutions(taskId);
      if (
        executions.some((dispatchExecution) =>
          ['unknown', 'starting', 'recoverable'].includes(dispatchExecution.state),
        )
      )
        return undefined;
      return executions.some((dispatchExecution) => dispatchExecution.state === 'running');
    },
  });
  const summary = (task: ReturnType<TaskService['get']>) => ({
    id: task.id,
    requesterId: task.requesterId,
    goal: task.goal,
    status: task.status,
    threadId: task.threadId,
    allowedInputPeers: task.authorization.allowedPeers,
    executionKind: task.preferredHarness === 'external' ? ('external' as const) : ('managed' as const),
  });
  const information: InformationService = new InformationService({
    information: informationRecords,
    routing: db.repository('information_routing'),
    clarifications: db.repository('clarifications'),
    threads: db.repository('threads'),
    subscriptions: db.repository('subscriptions'),
    tasks: {
      get: (id) => {
        try {
          return summary(tasks.get(id));
        } catch (error) {
          if (error instanceof TaskNotFoundError) return undefined;
          throw error;
        }
      },
      list: () => tasks.list().map(summary),
    },
    uow: db,
    clock,
    ids,
    ownerId: identity.ownerId,
  });
  const agenda: WorkAgendaFlow = new WorkAgendaFlow(new WorkAgenda({
    goals:db.repository('agenda_goals'), steps:db.repository('agenda_steps'), schedule:db.repository('metadata'),
    clock, uow:db, ownerId:identity.ownerId,
    onFeedback:goal => coordinator.enqueue({kind:'agenda_fact',eventKey:`agenda:goal:${goal.id}:${goal.revision}`,goalId:goal.id}),
  }), {
    coordinator, tasks, execution, communication:() => communicationFlow, clock, owner, agentId:identity.agentId, hash:digest,
    createTask:(text,sourceId,sourceRef,criteria) => informationFlow.createOwnerTask(owner,{ text, sourceId, threadId:sourceId, criteria },sourceRef),
    addInput:(taskId,text,sourceId,sourceRef) => {
      const received = information.receive({ principal:owner,taskRef:taskId,threadId:tasks.get(taskId).threadId,sourceId,sourceRef,text });
      const input = tasks.addInput(taskId,owner,received.information.id,text);
      information.bind(received.information.id,taskId,{ subscribe:false,inputId:input.id,reason:'按主人授权的工作议程续办' });
      return input.id;
    },
  });
  agenda.store.settings();
  coordinatorFlow = new CoordinatorFlow({
    feedback,
    feedbackNotice: (id) => feedback.notice(id),
    coordinator,
    tasks,
    information,
    hasHumanResultDelivery: (task, result) => communicationFlow.hasHumanResultDelivery(task, result),
    operations,
    identity,
    owner,
    ids,
    clock,
    uow: db,
    history: new RuntimeTaskHistoryReader({ tasks, information, identity, clock, ids, activity:historyActivity }),
    hash: digest,
    authorization,
    policy,
    memoryCoordinator: memory.coordinator,
    memoryFlow,
    contextRead: (resource, scope) => context.read(resource, scope),
    contextList: (path, scope) => connector.list(path,scope),
    verifyArtifact: (id, expectedHash) => artifacts.bytes(id, expectedHash),
    agenda,
    reviewModel: overrides.coordination,
  });
  if (coordinator.enabled) coordinator.session('owner-main', coordinatorFlow.fingerprint());
  const workspaceChat = new WorkspaceChat({flow:workspaceFlow,snapshots:workspaceSync,replies:workspaceReplies,coordinator,uow:db,
    previousMessage: info => information.previousMessage(info),
    ...identity,tasks:()=>tasks.list(),scope:info=>coordinatorFlow.scopeKey(info),fingerprint:info=>coordinatorFlow.fingerprint(info),
    delivered: taskId => communicationFlow.submittedDeliveries(taskId).filter(delivery => delivery.ownerVisible).flatMap(delivery =>
      delivery.artifacts.map(artifact => ({ id:artifact.id, name:artifact.name, replyId:delivery.replyId, at:delivery.acceptedAt }))),
    complete:(info,text)=>{
      information.recordDisposition(info.id,'resource',text);
      if (info.sourceRef.kind === 'authenticated-communication') communicationFlow.notifyWorkspaceReply(info.id);
    }});
  const informationFlow: InformationFlow = new InformationFlow({
    agentManagement,
    observationCurrent: info => observations.current(info),
    updateAgenda: (info,change) => agenda.ownerChange(info.id,change),
    ownerQuote: info => {
      const quote = communicationFlow.quotedOwnerReply(info);
      if (quote) return { agendaGoal: quote.original && agenda.confirmedGoal(quote.original) };
    },
    registerCalendar: (sourceInformationId, schedule, instruction) => {
      if (!communicationFlow.calendarSourceCurrent(sourceInformationId)) return false;
      observations.registerCalendar({ sourceInformationId, schedule, instruction });
      return true;
    },
    notifyConversationReply: info => communicationFlow.notifyConversationReply(info.id),
    recentTaskReplies: info => communicationFlow.recentTaskReplies(info),
    isCurrentOwnerSource: info => communicationFlow.isCurrentOwnerSource(info),
    ownerWorkspace: {
      select: (text, id, nodeId) => workspaceFlow.explicit(text, id, nodeId),
      candidate: info => workspaceChat.candidate(info),
      handle: (info, isCurrent) => workspaceChat.handle(info, isCurrent),
    },
    groupContext: info => info.location.kind === 'group' && info.sourceRef.kind === 'authenticated-communication'
      ? imRoutes.groupContext(info.sourceId, info.location.id, info.principal.id) : undefined,
    feedback,
    information,
    decisions,
    tasks,
    operations,
    identity,
    uow: db,
    authorization,
    workerSelection,
    learning: memoryFlow,
    onRouting: (event) =>
      metadata.save({ id: `routing-event:${ids.next()}`, ...event, at: clock.now() } as Entity),
    clarificationDelivery: {
      send: (record, original) => communicationFlow.askClarification(record, original),
    },
  });
  const communication: CommunicationService = new CommunicationService({
    selfPeerId: config.agentId,
    store: communicationPersistence(
      {
        peers: db.repository('comm_peers'),
        channels: db.repository('comm_channels'),
        inbox: db.repository('comm_inbox'),
        outbox: db.repository('comm_outbox'),
      },
      db,
    ),
    resolveToken: (id) => peers.get(id)?.outgoingToken,
    transportFor: (peer, message) => imRoutes.transportFor(peer.id, message),
    beforeSend: (message) =>
      message.id.startsWith('feedback:')
        ? feedbackFlow!.preflight(message)
        : communicationFlow.preflight(message),
    feedback,
  });
  const imRoutes = new DirectImRoutes(db.repository('comm_direct_im'), db, identity,
    communication, (peerId, message) => communicationFlow.validateInbound(peerId, message),
    message => communicationFlow.privateReplyFiles(message),
    message => communicationFlow.isCalendarPost(message));
  const directIm = await directChannels(config, imRoutes, () => {
    for (const record of communication.listOutbox())
      if (record.lastFailure?.code.endsWith('ONEBOT_OFFLINE'))
        communication.retryPending(record.id);
  });
  workers.defer(() => directIm.close());
  const resolveOwnerDecision = (principal: Principal, id: string, input: Parameters<RuntimeApi['decide']>[1]) =>
    db.run(() => {
      const decision = tasks.decision(id);
      const task = tasks.resolveDecision(id, principal, input);
      if (decision?.status !== 'pending') return task;
      communicationFlow.resolveDisclosure(id);
      const continuedTask = nativeFlow.applyOwnerDecision(decision, input.approved, task, principal);
      memoryFlow.applyOwnerDecision(decision, input.approved, principal);
      return continuedTask;
    });
  communicationFlow = new CommunicationFlow({
    workerSelection,
    onReplyEvidence:(taskId,key) => agenda.capture(taskId,'delivery:'+key),
    reviewReply: overrides.reviewReply ?? (input => coordinatorFlow.reviewReply(input)),
    isNativeGroupSource: (messageId, locationId, peerId) => imRoutes.isGroupSource(messageId, locationId, peerId),
    platformOwnerSource: (messageId, locationId) => imRoutes.platformOwnerSource(messageId, locationId),
    platformWorkRequester: (messageId, locationId, actorId) => imRoutes.workRequester(messageId, locationId, actorId),
    hasPeerCredential: peerId => !!peers.get(peerId)?.tokenHash,
    resolveOwnerDecision,
    workspaceReply: id => workspaceReplies.get(id),
    feedback,
    communication,
    artifacts,
    tasks,
    information,
    informationFlow,
    q: memory.coordinator,
    operations,
    metadata,
    uow: db,
    identity,
    external,
    execution,
    authorization,
    externalTask: (peerId, reference) =>
      execution
        .listExecutions()
        .find(
          (dispatchExecution) =>
            dispatchExecution.placement.harness === 'external' &&
            dispatchExecution.placement.nodeId === `peer:${peerId}` &&
            dispatchExecution.session?.opaqueRef === `external:${reference}` &&
            tasks.get(dispatchExecution.taskId).currentAssignmentId === dispatchExecution.id &&
            tasks.get(dispatchExecution.taskId).assignmentEpoch === dispatchExecution.epoch,
        )?.taskId,
  });
  communication.setHandler((message) => communicationFlow.process(message));
  feedbackFlow = new FeedbackFlow({
    feedback,
    communication,
    information,
    tasks,
    routes: db.repository('feedback_routes'),
    identity,
    clock,
    uow: db,
    operations: () => operations.list(),
    onTaskNotice: (notice: FeedbackNotice) => {
      if (
        notice.taskId &&
        ['DISCLOSURE_REJECTED', 'DELIVERY_BODY_TOO_LARGE', 'DELIVERY_ARTIFACTS_TOO_LARGE'].includes(
          notice.code,
        ) &&
        notice.state !== 'resolved'
      )
        coordinator.enqueue({
          eventKey: `feedback:${notice.id}`,
          kind: 'runtime_feedback',
          taskId: notice.taskId,
          feedbackId: notice.id,
        });
    },
  });
  const observations = new ObservationFlow({
    onCalendarDue: (watch, at) => communicationFlow.submitCalendarOccurrence(watch, at),
    feedback,
    watches: db.repository('watches'),
    context,
    information: informationFlow,
    records: information,
    clock,
    ownerId: identity.ownerId,
    agentId: identity.agentId,
    authorization: () => authorization(owner),
    permitted:(scope,resource) => policy.readDecision(scope,resource).outcome === 'allow',
    uow: db,
  });
  const executionFlow = new RuntimeExecutionFlow({
    workspaceHandoff:(prior,target,checkOnly)=>workspaceFlow.handoff(prior,target,checkOnly),
    workspaceCanStart:selection=>workspaceFlow.canStart(selection),
    workspaceForTask:(task,assignment)=>workspaceFlow.selection(task,assignment),
    eligiblePresetNodes: preset => catalogNodes().filter(node => workerPresetFitsNode(preset, node)).map(node => node.id),
    feedback,
    tasks,
    execution,
    memory: memoryFlow,
    artifacts,
    sources,
    uow: db,
    events,
    operations,
    config,
    onHandback: (input) => informationFlow.handback(input),
  });

  operations.register('feedback.publish', {
    execute: async (op) => {
      feedbackFlow!.publish(op.payload.noticeId);
    },
    reconcile: async () => 'retry',
  });

  operations.register('information.decide', {
    execute: async (op) => {
      try {
        await informationFlow.decide(op.payload.informationId, op.payload.routeRevision ?? 1);
      } catch (error) {
        if (op.attempts >= 3) {
          const info = information.get(op.payload.informationId);
          if (info.status === 'received' && (info.routeRevision ?? 1) === (op.payload.routeRevision ?? 1))
            information.recordDisposition(
              info.id,
              'defer',
              `Routing needs attention: ${error instanceof Error ? error.message.slice(0, 300) : 'unavailable'}`,
            );
          throw new PermanentOperationError(
            'Information routing could not complete; retained for explicit retry',
          );
        }
        throw error;
      }
    },
    reconcile: async () => 'retry',
  });
  operations.register('information.ask', {
    execute: async (op) => informationFlow.ask(op.payload.clarificationId),
    reconcile: async () => 'retry',
  });
  operations.register('execution.start', {
    execute: (op) => executionFlow.dispatch(op.payload.taskId, op.payload.assignmentId),
    reconcile: async () => 'retry',
  });
  operations.register('execution.input', {
    execute: async (op) => {
      await executionFlow.input(op.payload.taskId, op.payload.inputId, op.payload.assignmentId);
    },
    reconcile: async () => 'retry',
  });
  operations.register('execution.stop', {
    execute: async (op) => {
      await executionFlow.stop(op.payload.taskId, op.payload.assignmentId);
    },
    reconcile: async () => 'retry',
  });
  operations.register('task.finalize', {
    execute: async (op) => {
      await tasks.finalizeResultReport(op.payload.taskId, op.payload.reportId);
    },
    reconcile: async () => 'retry',
  });
  operations.register('notification.publish', {
    execute: async (op) =>
      communicationFlow.notification(
        op.payload.taskId,
        op.payload.recipientId,
        op.payload.text,
        op.payload.decisionId,
        op.payload.assignmentId,
        op.payload.sourceInputId,
        op.payload.notificationId,
        op.payload.replyId,
      ),
    reconcile: async () => 'retry',
  });
  operations.register('communication.prepare', {
    execute: async (op) => communicationFlow.prepare(op),
    reconcile: async () => 'retry',
  });
  operations.register('communication.deliver', {
    execute: async (op) => communicationFlow.deliver(op.payload.disclosureId),
    reconcile: async () => 'retry',
  });
  operations.register('followup.fire', {
    execute: async (op) => {
      const followup = tasks.fireFollowup(op.payload.followupId);
      if (followup.state === 'submitted')
        coordinator.enqueue({
          eventKey: `followup:${followup.id}`,
          kind: 'followup',
          taskId: followup.taskId,
        });
    },
    reconcile: async () => 'retry',
  });
  operations.register('memory.project', {
    execute: async () => {
      pumpMaintenance();
    },
    reconcile: async () => 'retry',
  });
  operations.register('memory.candidate', {
    execute: async () => {
      pumpMaintenance();
    },
    reconcile: async () => 'retry',
  });
  operations.register('memory.result_evidence', {
    execute: async (op) => {
      memoryFlow.completedEvidence(op.payload.taskId, op.payload.assignmentId);
    },
    reconcile: async () => 'retry',
  });

  let ticking: Promise<void> | undefined;
  let cognition: Promise<unknown> | undefined;
  let feedbackPumping: Promise<void> | undefined;
  let maintaining: Promise<void> | undefined;
  let closed = false;
  const syncController=new AbortController();
  const hostTransport=workspaceSync.transport(config.nodeId);
  let recoverWorkspaceBindings = true;
  const hostSyncTransport = {
    ...hostTransport,assignments:async()=>{
      if (recoverWorkspaceBindings) {
        for (const record of execution.listExecutions())
          if (record.workspace) pendingWorkspaceBindings.add(record.id);
        recoverWorkspaceBindings = false;
      }
      for (const id of pendingWorkspaceBindings) recordWorkspaceBinding(id);
      return hostTransport.assignments();
    },
  };
  const reportPumpFailure = (key: string, error: unknown): void => {
    feedback.report({
      key: `runtime:${key}`,
      source: 'runtime',
      code: 'RUNTIME_BACKGROUND_FAILED',
      state: 'retrying',
      severity: 'warning',
      audience: 'owner',
      message: '一个后台处理暂时未完成。',
      impact: '已保存的业务事实保留，其它工作继续推进。',
      next: '系统将按原记录重试；请关注对应模块的具体提示。',
    });
    // Preserve a bounded diagnostic locally; do not copy provider or transport errors into messages.
    metadata.save({
      id: `runtime-error:${key}`,
      at: clock.now(),
      error: error instanceof Error ? error.message.slice(0, 500) : 'Background pump failed',
    } as Entity);
  };
  const pumpMaintenance = (): void => {
    if (closed || maintaining) return;
    maintaining = memory.maintenance
      .flush()
      .then(() => {
        feedback.resolve('runtime:memory-maintenance', '记忆后台维护已恢复。');
      })
      .catch((error) => reportPumpFailure('memory-maintenance', error))
      .finally(() => {
        maintaining = undefined;
      });
  };
  const kickOperations = (): void => {
    if (closed) return;
    void operations.kickDue(32, 'control').catch((error) => reportPumpFailure('operations', error));
    if (!cognition)
      cognition = operations
        .runDue(8, 'cognition')
        .catch((error) => reportPumpFailure('cognition', error))
        .finally(() => {
          cognition = undefined;
        });
  };
  // A slow Worker/control call cannot prevent a later timer tick from delivering an explanation.
  // This pump performs only feedback work; it never resumes or repeats a business operation.
  const pumpFeedback = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (feedbackPumping) return feedbackPumping;
    feedbackPumping = (async () => {
      operations.retryFeedback();
      await operations.runDue(32, 'feedback');
      feedbackFlow!.syncDeliveries();
      await communication.flushOutbox('feedback');
      feedbackFlow!.syncDeliveries();
    })().finally(() => {
      feedbackPumping = undefined;
    });
    return feedbackPumping;
  };
  const tick = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (ticking) {
      const active = ticking;
      kickOperations();
      pumpMaintenance();
      void communication.flushOutbox('normal').catch((error) => reportPumpFailure('outbox', error));
      return pumpFeedback().then(() => active);
    }
    ticking = (async () => {
      operations.retryFeedback();
      kickOperations();
      await operations.runDue(32, 'feedback');
      // Recover persisted transport facts before an external result can freeze input coverage.
      communicationFlow.syncReceipts();
      if (hostWorkerEnabled) execution.heartbeat(config.nodeId, bootId);
      await observations.poll();
      await execution.poll();
      await executionFlow.processFacts();
      informationFlow.syncDispositions();
      await memoryFlow.processInvalidations();
      await communication.processInbox();
      kickOperations();
      coordinatorFlow?.kick();
      await external.flush();
      await communication.flushOutbox('normal');
      communicationFlow.syncReceipts();
      feedbackFlow!.syncDeliveries();
      pumpMaintenance();
      await executionFlow.recover();
      feedback.resolve('runtime:tick', '运行宿主已恢复正常推进。');
      await pumpFeedback();
    })()
      .catch(async (error) => {
        feedback.report({
          key: 'runtime:tick',
          source: 'runtime',
          code: 'RUNTIME_CYCLE_FAILED',
          state: 'retrying',
          severity: 'error',
          audience: 'owner',
          message: '运行宿主的一次推进周期未能完成。',
          impact: '部分后台处理可能延迟，已有持久状态仍保留。',
          next: '系统会在下一周期重试；请同时关注具体模块的提示。',
        });
        await pumpFeedback();
        throw error;
      })
      .finally(() => {
        ticking = undefined;
      });
    return ticking;
  };
  const allDependencies = () => tasks.list().flatMap((task) => tasks.dependencies(task.id));
  function assignmentView(taskId?: string) {
    const assignments = tasks.assignments(taskId);
    const executions = execution.listExecutions(taskId);
    const byAssignment = new Map(executions.map((value) => [value.id, value]));
    return {
      assignments: assignments.map((assignment) => ({
        ...assignment,
        execution: byAssignment.get(assignment.id),
      })),
      work: executions.flatMap((execution) => execution.work ?? []),
      inputReceipts: executions.flatMap((execution) => execution.inputs ?? []),
    };
  }
  function taskView(id: string) {
    const dispatch = assignmentView(id);
    const deliveredResults = communicationFlow.submittedDeliveries(id);
    return {
      task: tasks.get(id),
      workspaceBindings: workspaceFlow.bindings(id),
      workspaceReplies: workspaceReplies.list().filter(r=>r.taskId===id),
      routing: information.routingHistory().filter((route) => route.taskId === id),
      inputs: tasks.inputs(id),
      ...dispatch,
      deliveredResults,
      // Existing clients can continue reading historical delivery records under this name.
      acceptedResults: deliveredResults,
      decisions: tasks.decisions(id),
      nativePermissionReviews: nativeFlow.permissionReviews(id),
      followups: tasks.followups(id),
      dependencies: tasks.dependencies(id),
      artifacts: artifacts.list(id),
      assessments: tasks.assessments(id),
    };
  }
  const readViews = {
    tasks: () => tasks.list(),
    assignments: () => assignmentView().assignments,
    decisions: () => tasks.decisions(),
    followups: () => tasks.followups(),
    policies: () => policy.listRules(),
    nodes: catalogNodes,
    workerPresets: () => presets.list(),
    workerDispatchPreferences: getWorkerDispatchPreferences,
    peers: () => communication.listPeers(),
    channels: () => communication.listChannels(),
    deliveries: () => memory.coordinator.deliveries(),
    disclosures: () => memory.coordinator.disclosures(),
    clarifications: () => information.listClarifications(),
    events: () => events.list(),
    memory: () => ({
      facts: memory.knowledge.currentFacts(),
      candidates: memory.coordinator.candidates(),
      deliveries: memory.coordinator.deliveries(),
      disclosures: memory.coordinator.disclosures(),
      state: memory.knowledge.state(),
    }),
  };
  const api: RuntimeApi = {
    hostModels: {
      view: modelSettings.view,
      needsSetup: () => hostModels.needsSetup(),
      save: modelSettings.save,
      worker: target => hostModels.worker(target),
    },
    imOwnerAccounts: imRoutes,
    taskIntakeSettings: () => policy.taskIntakeSettings(),
    setTaskIntakeSettings: settings => policy.setTaskIntakeSettings(settings, owner),
    workspaces:workspaceFlow, workspaceNodes,workspaceSync,
    saveWorkerPreset,
    saveWorkerDispatchPreferences,
    refreshWorkerCatalog: async nodeId => refreshWorkerCatalog(nodeId),
    feedback: () => feedback.snapshot(),
    acknowledgeFeedback: (id) => feedback.acknowledge(id),
    coordinator: () => coordinator.snapshot(),
    agenda,
    review: (taskId) => coordinatorFlow!.review(taskId),
    owner,
    health: () => ({
      ok: !closed,
      kernel: 'v0.2.1',
      agentId: identity.agentId,
      ownerId: identity.ownerId,
      hostWorkerEnabled,
      workerHarnesses: execution.listNodes().find((node) => node.id === config.nodeId)?.harnesses ?? [],
      defaultHarness,
      memoryConfigured: !!core,
      conformance: 'local-v0.2.1-with-input-ownership',
      resultPolicy: 'worker-owned',
      inputOwnership: 'worker-handback-with-router-history',
      coordinatorMode: coordinator.enabled ? 'persistent-native-session' : 'custom-model-port',
      inputDeliveryMode: 'central-intent-native-queues',
      feedbackMode: 'durable-runtime-feedback',
    }),
    view: (name) => readViews[name](),
    snapshot: () => {
      const memoryView = readViews.memory();
      return {
        workspaces:workspaceFlow.list().map(workspace=>({...workspace,sync:workspaceSync.view(workspace.id)})),
        workspaceReplies:workspaceReplies.list(),
        feedback: feedback.snapshot(),
        coordinator: coordinator.snapshot(),
        agenda: agenda.view(),
        agendaInbox: agenda.inbox(),
        identity,
        defaultHarness,
        defaultAgentProfileId:
          defaultHarness === 'dsh'
            ? (config.dshProfileId ?? 'default')
            : defaultHarness === 'pi'
              ? config.piProfileId
              : 'default',
        tasks: readViews.tasks(),
        decisions: readViews.decisions(),
        followups: readViews.followups(),
        dependencies: allDependencies(),
        ...assignmentView(),
        nodes: readViews.nodes(),
        workerPresets: readViews.workerPresets(),
        workerDispatchPreferences: readViews.workerDispatchPreferences(),
        operations: operations.list(),
        information: information.list(),
        routing: information.routingHistory(),
        routingEvents: metadata.list().filter((r) => r.id.startsWith('routing-event:')),
        clarifications: readViews.clarifications(),
        subscriptions: information.listSubscriptions(),
        policies: readViews.policies(),
        memory: memoryView,
        peers: readViews.peers(),
        channels: readViews.channels(),
        inbox: communication.listInbox(),
        outbox: communication.listOutbox(),
        artifacts: artifacts.list(),
        watches: observations.list(),
        notifications: metadata.list().filter((r) => r.id.startsWith('notification:')),
        deliveries: memoryView.deliveries,
        disclosures: memoryView.disclosures,
        events: readViews.events(),
        contextReads: metadata.list().filter((r) => r.id.startsWith('context-read:')),
      };
    },
    clarifications: () => information.listClarifications(),
    replyClarification: async (id, input) =>
      informationFlow.receive({
        principal: owner,
        sourceId: input.sourceId ?? ids.next(),
        text: input.text,
        clarificationRef: id,
      }),
    receive: async (input) =>
      informationFlow.receive({
        principal: owner,
        sourceId: input.sourceId,
        text: input.text,
        threadId: input.threadId,
        taskRef: input.taskId,
        replyTo: input.replyTo,
        followup: input.followup,
        clarificationRef: input.clarificationRef,
        location: input.location,
      }),
    task: taskView,
    taskTranscript: (taskId, after) => {
      tasks.get(taskId);
      return db.transcript.page(after, taskId);
    },
    nodeTranscript: (nodeId, records) => db.run(() => {
      for (const { assignmentId, activity } of records) {
        const dispatch = execution.getExecution(assignmentId);
        if (dispatch.placement.nodeId !== nodeId)
          throw Object.assign(new Error('This node does not own the Assignment'), { statusCode: 403 });
        db.transcript.save({ assignmentId, taskId: dispatch.taskId, harness: dispatch.placement.harness }, activity);
      }
    }),
    reference: (taskId, input) =>
      informationFlow.reference(
        taskId,
        input.informationId
          ? { informationId: input.informationId }
          : {
              principal: owner,
              sourceId: input.sourceId ?? ids.next(),
              text: input.text ?? '',
              threadId: input.threadId,
            },
        input.reason ?? 'Owner provided reference context',
        input.subscribe ?? false,
        input.deliveryIntent,
      ),
    routing: (informationId) => information.routingHistory(informationId),
    retryInformation: (informationId) => informationFlow.retry(informationId),
    updateRequirements: (id, input) =>
      db.run(() => {
        memoryFlow.assertContextReviewResolved(id);
        const task = tasks.updateRequirements(id, owner, input);
        memoryFlow.retireRouterContextAfterRejectedReview(task, owner);
        return task;
      }),
    createTask: (input) => informationFlow.createOwnerTask(owner, input),
    decide: async (id, input) => resolveOwnerDecision(owner, id, input),
    stop: async (id) =>
      db.run(() => {
        const task = tasks.requestStop(id, owner);
        coordinator.enqueue({
          eventKey: `owner-stop:${id}:${task.revision}`,
          kind: 'owner_stop',
          taskId: id,
        });
        return task;
      }),
    resume: async (id) =>
      db.run(() => {
        const task = tasks.resume(id, owner);
        coordinator.enqueue({
          eventKey: `owner-resume:${id}:${task.assignmentEpoch}`,
          kind: 'owner_resume',
          taskId: id,
        });
        return task;
      }),
    accept: async (id) => tasks.accept(id, owner),
    updateMemoryAuthorization: (id, allowMemory) =>
      db.run(() => {
        const task = tasks.updateMemoryAuthorization(id, owner, allowMemory);
        memoryFlow.fenceUnauthorizedContexts(id);
        return task;
      }),
    migrate: async (id, input) => {
      tasks.authorizePlacement(id, owner, input.nodeId, input.toolNodeId);
      return executionFlow.migrate(id, input);
    },
    reconcileNativeEffect: async (id, assignmentId, toolCallId, input) => {
      const dispatchExecution = execution.getExecution(assignmentId);
      if (dispatchExecution.taskId !== id) throw new Error('Native action belongs to another Task');
      tasks.get(id);
      const reference = nativeReconciliationId(assignmentId, toolCallId);
      const existing = metadata.get(reference) as NativeReconciliationRecord | undefined;
      if (
        existing &&
        (existing.disposition !== input.disposition ||
          (input.summary !== undefined && input.summary !== existing.summary))
      )
        throw new Error('Native action reconciliation conflicts with the recorded owner conclusion');
      if (!existing)
        metadata.save({
          id: reference,
          kind: 'native_reconciliation',
          taskId: id,
          assignmentId,
          toolCallId,
          ...input,
        } as NativeReconciliationRecord);
      const receipt = await execution.reconcileNativeTool(assignmentId, toolCallId, input.disposition);
      if (receipt.stage === 'confirmed') recordNativeConclusion(assignmentId, toolCallId);
      return receipt;
    },
    controlWork: async (id, assignmentId, control) => {
      if (execution.getExecution(assignmentId).taskId !== id)
        throw new Error('Managed work belongs to another Task');
      const result = await execution.controlWork(assignmentId, control);
      return result;
    },
    delegate: async (id, input) => tasks.delegateRequest(id, owner, input),
    followup: (id, input) => tasks.scheduleFollowup(id, owner, input),
    learn: async (input) => memoryFlow.ownerLearn(owner, input),
    forget: async (key) => memoryFlow.ownerForget(owner, key),
    recall: (query) => memoryFlow.ownerRecall(owner, query),
    resolveLearning: async (id, approved) =>
      memoryFlow.resolveLearning(owner, id, approved ? 'accept' : 'reject'),
    approveDisclosure: async (id) =>
      nativeFlow.ownsDisclosure(id)
        ? nativeFlow.approveDisclosure(id)
        : communicationFlow.approveDisclosure(id),
    replaceDisclosure: async (id, input) => communicationFlow.replaceDisclosure(id, input),
    rebuildMemory: async () => {
      memory.maintenance.requestRebuild();
      pumpMaintenance();
      return memory.knowledge.state();
    },
    registerPeer: (input) => {
      if (isDirectPeer(input.id)) throw new Error('Direct IM identities are registered by their authenticated channel');
      if (
        input.token &&
        (digest(input.token) === digest(config.token) ||
          nodeCredentials.list().some((c) => tokenMatches(c.tokenHash, input.token!)) ||
          peers.list().some((c) => c.id !== input.id && tokenMatches(c.tokenHash, input.token!)))
      )
        throw new Error('Credential must be unique to its authenticated principal');
      const { id, kind, displayName, endpoint } = input;
      const peer = communication.registerPeer({ id, kind, displayName, endpoint });
      if (input.token)
        peers.save({
          id: peer.id,
          tokenHash: digest(input.token),
          outgoingToken: input.outgoingToken ?? input.token,
        });
      for (const group of input.groups ?? [])
        metadata.save({ id: `group:${group.id}`, audienceIds: [...new Set(group.audienceIds)] } as Entity);
      if (peer.kind === 'agent')
        execution.registerNode({
          id: `peer:${peer.id}`,
          roles: ['harness'],
          harnesses: ['external'],
          harnessCapabilities: {
            external: external.capabilities({ nodeId: `peer:${peer.id}`, harness: 'external' }),
          },
          resources: [],
          lastSeenAt: clock.now(),
          bootId: 'independent',
          presence: 'independent',
        });
      return peer;
    },
    channel: (peerId, close) =>
      close ? (communication.closeChannel(peerId), { closed: true }) : communication.openChannel(peerId),
    incoming: async (peerId, body) => {
      if (isDirectPeer(peerId)) throw new Error('Direct IM identities require their authenticated channel');
      return communicationFlow.validateInbound(peerId, body);
    },
    authenticatePeer: (token) => peers.list().find((c) => tokenMatches(c.tokenHash, token))?.id,
    registerNode: (input) => {
      if (
        input.id === config.nodeId ||
        input.id.startsWith('peer:') ||
        digest(input.token) === digest(config.token) ||
        peers.list().some((c) => tokenMatches(c.tokenHash, input.token)) ||
        nodeCredentials.list().some((c) => c.id !== input.id && tokenMatches(c.tokenHash, input.token))
      )
        throw new Error('Execution node identity or credential conflict');
      nodeCredentials.save({
        id: input.id,
        tokenHash: digest(input.token),
        nodeRegistration: {
          roles: input.roles,
          harnesses: input.harnesses,
          resources: input.resources,
        },
      });
      const { token: _, ...node } = input;
      return execution.registerNode({
        ...node,
        lastSeenAt: '1970-01-01T00:00:00.000Z',
        bootId: 'not-yet-connected',
      });
    },
    authenticateNode: (id, token) => {
      const credential = nodeCredentials.get(id);
      return !!credential && tokenMatches(credential.tokenHash, token);
    },
    nodeHeartbeat: async (id, input) => {
      const incoming = input as NodeHeartbeat &
        Partial<Pick<ExecutionNode, 'roles' | 'harnesses' | 'resources'>>;
      const old = execution.listNodes().find((n) => n.id === id);
      if (!old) throw new Error('Execution node is not registered');
      const permitted = nodeCredentials.get(id)?.nodeRegistration ?? old;
      const harnesses = permitted.harnesses.filter(
        (harness) => incoming.harnesses?.includes(harness) ?? old.harnesses.includes(harness),
      );
      const heartbeat: NodeHeartbeat = {
        ...incoming,
        agentProfiles: incoming.agentProfiles?.filter((profile) =>
          harnesses.includes(profile.harness ?? 'pi'),
        ),
        harnessCapabilities: incoming.harnessCapabilities
          ? Object.fromEntries(
              Object.entries(incoming.harnessCapabilities).filter(([harness]) => harnesses.includes(harness)),
            )
          : undefined,
      };
      execution.registerNode({
        ...old,
        harnesses,
        roles: permitted.roles.filter((role) => incoming.roles?.includes(role) ?? old.roles.includes(role)),
        resources: permitted.resources.filter(
          (resource) => incoming.resources?.includes(resource) ?? old.resources.includes(resource),
        ),
      });
      if (incoming.workerCatalog)
        directory.update(
          id,
          incoming.workerCatalog.map((entry) => ({
            ...entry,
            enabled: entry.enabled && permitted.harnesses.includes(entry.harness),
          })),
          incoming.catalogRefreshId,
        );
      broker.heartbeat(id, heartbeat);
      execution.heartbeat(id, heartbeat.bootId, heartbeat.agentProfiles, heartbeat.harnessCapabilities);
      await refreshNodeFacts(id, heartbeat);
      return { ok: true, refreshCatalog: directory.read(id).pending };
    },
    nodePoll: (id) => broker.poll(id).map(deviceModelHint),
    watchNodeCommands: (id, notify) => broker.watchCommands(id, notify),
    takeNodeCommands: (id, sent) => broker.takeForConnection(id, sent).map(deviceModelHint),
    nodeFileCommand: (id, commandId) => broker.fileCommand(id, commandId),
    nodeEvents: async (id, input) => {
      const heartbeat = input as NodeHeartbeat;
      broker.receive(id, heartbeat);
      await refreshNodeFacts(id, heartbeat);
      return { ok: true };
    },
    uploadNodeArtifact: (nodeId, input, content) => broker.uploadArtifact(nodeId, input, content),
    downloadNodeArtifact: (nodeId, assignmentId, epoch, id) => broker.downloadArtifact(nodeId, assignmentId, epoch, id),
    nodeBridge: async (id, input) => {
      const request = input as NodeBridgeRequest;
      const result = await broker.bridge(id, request);
      if (request.kind === 'native_after') {
        const dispatchExecution = execution.getExecution(request.assignmentId);
        execution.applyObservation(
          dispatchExecution.id,
          await broker.observe(dispatchExecution.id, dispatchExecution.placement),
        );
      }
      return result;
    },
    setPolicy: (input) =>
      db.run(() => {
        const rule = policy.setRule(
          { ...input, id: input.id ?? ids.next(), action: input.action as PolicyAction },
          owner,
        );
        if (input.action === 'read_context') memoryFlow.fenceUnauthorizedContexts();
        return rule;
      }),
    observe: (input) =>
      observations.register({ ...input, id: input.id ?? ids.next(), enabled: input.enabled ?? true }),
    setObservationEnabled: (id, enabled) => observations.setEnabled(id, enabled),
    artifact: async (id) => {
      const ref = artifacts.get(id);
      if (!ref) throw new Error('Artifact not found');
      return { name: ref.name, mediaType: ref.mediaType, text: await artifacts.text(id) };
    },
    downloadArtifact: async (id) => {
      const ref = artifacts.get(id);
      if (!ref) throw new Error('Artifact not found');
      return {id, name: ref.name, mediaType: ref.mediaType, contentHash:ref.contentHash, content:await artifacts.bytes(id)};
    },
    tick,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        syncController.abort();
        await hostSync;
        operations.stopScheduling();
        await ticking?.catch(() => {});
        await feedbackPumping?.catch(() => {});
        await coordinator.close();
        await cognition?.catch(() => {});
        await coordinatorFlow?.close();
        await operations.drain();
        await liveWorkers.disposeAsync();
        await communication.drainOutbox();
        await maintaining?.catch(() => {});
        await execution.poll();
        await executionFlow.processFacts();
      } finally {
        try {
          await liveWorkers.disposeAsync();
        } finally {
          await liveStorage.disposeAsync();
        }
      }
    },
  };
  upgradeKernelProtocol({
    metadata,
    operations: db.repository<import('../kernel/operations/index.js').Operation>('operations'),
    tasks,
    uow: db,
  });
  operations.recover();
  communicationFlow.resumeWaitingDeliveries();
  const hostSync = runWorkspaceSync(new WorkspaceSyncDevice(workspaceFiles, config.dataDir, hostSyncTransport), {
    signal: syncController.signal,
    intervalMs: config.workspaceSyncIntervalMs,
    onError: error => reportPumpFailure('workspace-sync', error),
  });
  const liveWorkers = workers.move();
  const liveStorage = storage.move();
  return {
    api,
    directIm,
    services: {
      agenda: agenda.store,
      feedback,
      tasks,
      execution,
      information,
      decisions,
      memory,
      operations,
      policy,
      communication,
      observations,
      coordinator,
    },
    flows: {
      feedback: feedbackFlow,
      information: informationFlow,
      coordinator: coordinatorFlow,
      memory: memoryFlow,
      nativeAgent: nativeFlow,
      execution: executionFlow,
      communication: communicationFlow,
    },
    config,
  };
}
