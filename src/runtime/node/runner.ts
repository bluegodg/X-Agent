import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openAssignmentJournal } from '../../adapters/harness/assignment-journal.js';
import { executeFileAction } from '../../connectors/files.js';
import { acquireHostLease } from '../../host/lease.js';
import type {
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerGateway,
  WorkerObservation,
} from '../../kernel/execution/contracts.js';
import type { NativeGatewaysOptions } from '../adapters/execution/native-gateways.js';
import { confirmedWorkerStop, MAX_ARTIFACT_BYTES, retainInputForNextAssignment } from '../../kernel/execution/contracts.js';
import type {
  NodeBridgeRequest,
  NodeCommand,
  NodeCommandReceipt,
  NodeHeartbeat,
} from '../adapters/execution/node-broker.js';
import { packNodeEvents } from './batches.js';
import { nodeStartCommandId } from '../adapters/execution/node-broker.js';
import type { NativeGatewayModel } from '../adapters/execution/native-worker-port.js';
import { WorkerTranscript } from '../storage/worker-transcript.js';
import { loadPiAgentProfiles } from '../profiles.js';
import type { DshAgentProfile } from '../../adapters/harness/dsh-types.js';
import { WorkspaceDeviceFiles, type WorkspaceRootGrant } from '../workspace-node-files.js';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceRequestHandler } from './workspace-requests.js';
import { runNodeControl } from './control-client.js';
import { runWorkspaceSync, WorkspaceSyncDevice, workspaceSyncHttp } from './workspace-sync.js';

interface JournalEntry {
  id: string;
  command: NodeCommand;
  state: 'executing' | 'finished';
  receipt?: NodeCommandReceipt;
  acknowledged?: boolean;
  shutdownInterrupted?: boolean;
}
class NodeJournal {
  private readonly db: DatabaseSync;
  readonly transcript: WorkerTranscript;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.db = openAssignmentJournal(
      resolve(directory, 'node-journal.sqlite'),
      'CREATE TABLE commands(id TEXT PRIMARY KEY, value TEXT NOT NULL)',
    );
    this.transcript = new WorkerTranscript(this.db);
  }
  list(): JournalEntry[] {
    return this.db
      .prepare('SELECT value FROM commands ORDER BY rowid')
      .all()
      .map((row) => JSON.parse(String(row.value)) as JournalEntry);
  }
  get(id: string): JournalEntry | undefined {
    const row = this.db.prepare('SELECT value FROM commands WHERE id=?').get(id);
    return row ? (JSON.parse(String(row.value)) as JournalEntry) : undefined;
  }
  save(entry: JournalEntry): void {
    this.db
      .prepare(
        'INSERT INTO commands(id,value) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
      )
      .run(entry.id, JSON.stringify(entry));
  }
  close(): void {
    this.transcript.close();
    this.db.close();
  }
}
import type { NativeWorkerHarness } from '../../kernel/shared/worker-preset.js';
import { WorkerDiscovery } from '../worker-catalog.js';
import { availableWorkerHarnesses, workerNodeAdvertisement } from '../worker-directory.js';

export interface ExecutionNodeRunnerOptions {
  hostUrl: string;
  nodeId: string;
  token: string;
  dataDir: string;
  resources: Record<string, string>;
  workspaceRoots?: readonly WorkspaceRootGrant[];
  artifactRoot: string;
  modelProfiles: NativeGatewaysOptions['modelProfiles'];
  agentProfiles?: NativeGatewaysOptions['agentProfiles'];
  dshProfiles?: Record<string, DshAgentProfile>;
  harnesses?: NativeWorkerHarness[];
  discoverWorkers?: boolean;
  codexBinary?: string;
  claudeBinary?: string;
  roles?: Array<'tools' | 'harness'>;
  pollIntervalMs?: number;
  workspaceSyncIntervalMs?: number;
  signal?: AbortSignal;
  gateway?: WorkerGateway;
  http?: typeof fetch;
  onConnectionError?: () => void;
}
/** This runner reports facts only. The Host's D/T own scheduling and business decisions. */
export async function runExecutionNode(options: ExecutionNodeRunnerOptions): Promise<void> {
  const base = new URL(options.hostUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password)
    throw new Error('Invalid Host endpoint');
  if (options.token.length < 16 || !options.nodeId)
    throw new Error('Node identity and private token are required');
  mkdirSync(options.dataDir, { recursive: true });
  const release = await acquireHostLease(options.dataDir);
  let journal: NodeJournal;
  try {
    journal = new NodeJournal(options.dataDir);
  } catch (error) {
    await release();
    throw error;
  }
  const bootId = randomUUID();
  const roles = options.roles ?? ['tools', 'harness'];
  const agentProfiles = roles.includes('harness')
    ? (options.agentProfiles ?? (await loadPiAgentProfiles({ dataDir: options.dataDir })))
    : {};
  const enabled: NativeWorkerHarness[] = options.harnesses ?? [
    'pi',
    ...(options.dshProfiles ? ['dsh' as const] : []),
  ];
  const workspaceFiles = new WorkspaceDeviceFiles(options.dataDir, options.workspaceRoots ?? [],
    [...Object.values(agentProfiles), ...Object.values(options.dshProfiles ?? {})]
      .flatMap(profile => profile.workspaceDir ? [profile.workspaceDir] : []));
  const discovery =
    roles.includes('harness') &&
    (options.discoverWorkers || enabled.includes('codex') || enabled.includes('claude'))
      ? new WorkerDiscovery({
          enabled,
          dataDir: options.dataDir,
          codexBinary: options.codexBinary,
          claudeBinary: options.claudeBinary,
          configuredModel: options.modelProfiles.default?.model,
          provider: options.modelProfiles.default?.provider,
          piAgentDir: agentProfiles.default?.agentDir,
        })
      : undefined;
  let catalogRefreshId: string | undefined;
  let publishedCatalog: string | undefined;
  let probing: Promise<void> | undefined;
  function refreshCatalog(id?: string) {
    if (!discovery || probing) return;
    probing = discovery
      .refresh()
      .then(() => {
        catalogRefreshId = id;
      })
      .catch(() => {})
      .finally(() => {
        probing = undefined;
      });
  }
  refreshCatalog();
  const http = options.http ?? fetch;
  const nodeRequest = async (route: string, init: RequestInit): Promise<Response> => {
    const response = await http(
      `${options.hostUrl.replace(/\/$/, '')}/v1/nodes/${encodeURIComponent(options.nodeId)}/${route}`,
      {
        ...init,
        headers: { authorization: `Bearer ${options.token}`, ...init.headers },
        signal: init.signal ?? AbortSignal.timeout(15_000),
        redirect: 'error',
      },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      if (
        body &&
        [
          'MEMORY_AUTHORIZATION_REQUIRED',
          'MODEL_CONTEXT_STALE',
          'MODEL_BOUNDARY_UNAVAILABLE',
          'NATIVE_INTERACTION_REQUIRED',
        ].includes(String(body.code))
      ) {
        const error = new Error(
          typeof body.question === 'string'
            ? body.question
            : typeof body.error === 'string'
              ? body.error
              : 'Node request was not admitted',
        );
        for (const key of [
          'code',
          'decisionId',
          'deliveryId',
          'taskId',
          'assignmentId',
          'question',
          'disposition',
          'interactionKind',
        ])
          if (typeof body[key] === 'string') Object.assign(error, { [key]: body[key] });
        if (typeof body.statusCode === 'number') Object.assign(error, { statusCode: body.statusCode });
        throw error;
      }
      throw Object.assign(new Error(`Node control request failed (${response.status})`), { statusCode: response.status });
    }
    return response;
  };
  const request = async <T>(route: string, body: unknown, signal?: AbortSignal): Promise<T> => {
    const response = await nodeRequest(route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    });
    return (await response.json()) as T;
  };
  const bridgeRequest = async <T>(
    spec: AssignmentExecutionSpec,
    kind: NodeBridgeRequest['kind'],
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> =>
    request<T>('bridge', {
      requestId: randomUUID(),
      assignmentId: spec.assignmentId,
      epoch: spec.epoch,
      kind,
      input,
    } satisfies NodeBridgeRequest, signal);
  const bridge: WorkerBridge = {
    recordWork: async (spec, work) => {
      await bridgeRequest(spec, 'work', { work });
    },
    beforeNativeTool: async (spec, call) => {
      await bridgeRequest(spec, 'native_before', { call });
    },
    afterNativeTool: async (spec, call, result) => {
      await bridgeRequest(spec, 'native_after', {
        call,
        result: { isError: result.isError, ...(result.error ? { error: result.error } : {}) },
      });
    },
    requestNativeUi: async (spec, request) => {
      // Permission review can take a full Router model turn before returning an answer or owner decision.
      const signal = request.permission ? AbortSignal.timeout(150_000) : undefined;
      const reply = await bridgeRequest<{ value: boolean | string | null }>(spec, 'native_ui', { request }, signal);
      return reply.value ?? undefined;
    },
    beforeModelRequest: async (spec) => {
      await bridgeRequest(spec, 'model_boundary', {});
    },
    readArtifact: (spec, id) => bridgeRequest(spec, 'artifact_read', { id }),
    readArtifactBytes: async (spec, id) => {
      const query = new URLSearchParams({ assignmentId: spec.assignmentId, epoch: String(spec.epoch) });
      const response = await nodeRequest(`artifacts/${encodeURIComponent(id)}?${query}`, { method: 'GET' });
      const name = response.headers.get('x-artifact-name');
      const contentHash = response.headers.get('x-content-sha256');
      const declaredSize = Number(response.headers.get('content-length'));
      if (!name || !contentHash || !response.body || declaredSize > MAX_ARTIFACT_BYTES) {
        await response.body?.cancel();
        throw Error('Invalid artifact download response');
      }
      const reader = response.body.getReader();
      let received = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        received += chunk.value.byteLength;
        if (received > MAX_ARTIFACT_BYTES) {
          await reader.cancel();
          throw Error('Artifact exceeds the download limit');
        }
        chunks.push(chunk.value);
      }
      const content = Buffer.concat(chunks, received);
      if (createHash('sha256').update(content).digest('hex') !== contentHash)
        throw Error('Downloaded artifact content identity changed');
      return { id, name: decodeURIComponent(name), content, contentHash,
        mediaType: response.headers.get('content-type') ?? 'application/octet-stream' };
    },
    requestMemory: (spec, query, purpose, executionRecipientId) =>
      bridgeRequest(spec, 'memory', {
        query,
        purpose,
        ...(executionRecipientId ? { executionRecipientId } : {}),
      }),
    proposeLearning: (spec, input) => bridgeRequest(spec, 'learning', { ...input }),
    delegate: (spec, input) => bridgeRequest(spec, 'delegate', { ...input }),
    handbackInput: (spec, input) => bridgeRequest(spec, 'handback', { ...input }),
    executeTool: (spec, input) => bridgeRequest(spec, 'tool', { ...input }),
    checkActive: (spec) => bridgeRequest<boolean>(spec, 'active', {}),
  };
  let closeOwned: (() => Promise<void>) | undefined;
  let local: WorkerGateway;
  if (options.gateway) local = options.gateway;
  else if (!roles.includes('harness'))
    local = {
      capabilities: () => ({
        persistentSession: false,
        liveInput: false,
        structuredIssues: false,
        memoryRequest: false,
        learningProposal: false,
        cooperativeStop: false,
        detachable: true,
      }),
      start: async () => {
        throw new Error('Tools-only execution node');
      },
      observe: async (assignmentId) => ({
        assignmentId,
        state: 'unknown',
        events: [],
        observedAt: new Date().toISOString(),
      }),
      deliverInput: async (assignmentId) => ({
        commandId: `input:${assignmentId}`,
        assignmentId,
        stage: 'unsupported',
        scope: 'local_assignment',
      }),
      requestStop: async (assignmentId) => ({
        commandId: `stop:${assignmentId}`,
        assignmentId,
        stage: 'unsupported',
        scope: 'local_assignment',
      }),
      detach: async (assignmentId) => ({
        commandId: `detach:${assignmentId}`,
        assignmentId,
        stage: 'confirmed',
        scope: 'local_tracking',
      }),
    };
  else {
    const { createNativeGateways } = await import('../adapters/execution/native-gateways.js');
    const owned = createNativeGateways({
      onActivity: journal.transcript.capture,
      resolveWorkspaceRoot: async (selection) => {
        if (selection.nodeId !== options.nodeId || !selection.rootPath)
          throw new Error('Invalid workspace location for this execution node');
        return workspaceFiles.resolveNativeRoot({rootPath:selection.rootPath, access:selection.access});
      },
      nodeId: options.nodeId,
      dataDir: options.dataDir,
      resources: options.resources,
      artifactRoot: options.artifactRoot,
      modelProfiles: options.modelProfiles,
      workerModel: async (harness, assignmentId) => {
        if (!journal.get(nodeStartCommandId(assignmentId))?.command.useDeviceModel) return;
        const confidentialLink = base.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
        const response = await nodeRequest('model-settings/' + harness, {
          method: 'GET', headers: confidentialLink ? {'x-agent-model-key': 'accept'} : {},
        });
        const {model} = await response.json() as {model: NativeGatewayModel | null};
        return model ?? undefined;
      },
      agentProfiles,
      dshProfiles: options.dshProfiles,
      codex: enabled.includes('codex') ? { binary: options.codexBinary } : undefined,
      claude: enabled.includes('claude') ? { binary: options.claudeBinary } : undefined,
      bridge,
      onArtifact: async (artifact, content) => {
        const spec = journal
          .list()
          .find(
            (entry) => entry.command.kind === 'start' && entry.command.assignmentId === artifact.assignmentId,
          )?.command.payload.spec;
        if (!spec) throw new Error('Artifact Assignment is not registered in the node journal');
        if (content !== undefined) {
          if (content.byteLength > MAX_ARTIFACT_BYTES) throw Error('Artifact exceeds the upload limit');
          const query = new URLSearchParams({
            assignmentId: spec.assignmentId, epoch: String(spec.epoch), name: artifact.name,
            mediaType: artifact.mediaType, contentHash: artifact.contentHash ?? createHash('sha256').update(content).digest('hex'),
          });
          const response = await nodeRequest(`artifacts?${query}`, {
            method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from(content),
          });
          return await response.json() as typeof artifact;
        }
        return bridgeRequest<typeof artifact>(
          spec,
          'artifact',
          artifact as unknown as Record<string, unknown>,
        ).then((uploaded) => ({ ...uploaded, text: undefined }));
      },
    });
    local = owned;
    closeOwned = () => owned.close();
  }
  const interrupted = new Map<string, WorkerObservation>();
  for (const entry of journal.list().filter((entry) => entry.state === 'executing')) {
    const command = entry.command;
    const receipt: NodeCommandReceipt = {
      commandId: command.id,
      assignmentId: command.assignmentId,
      stage: 'accepted',
      scope: 'local_assignment',
      state: 'interrupted',
      detail: 'Node process restarted during command; no automatic replay',
      ...(command.kind === 'tool'
        ? { effectState: 'uncertain' as const, error: 'Action outcome requires reconciliation' }
        : {}),
    };
    journal.save({ ...entry, state: 'finished', receipt });
    if (command.kind === 'start' && command.payload.spec) {
      const spec = command.payload.spec;
      interrupted.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'interrupted',
        events: [],
        observedAt: new Date().toISOString(),
        report: {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome: 'interrupted',
          text: 'Node restarted before Assignment startup was confirmed',
          artifacts: [],
        },
      });
    }
  }
  const activeSpecs = () =>
    journal
      .list()
      .flatMap((entry) =>
        entry.command.kind === 'start' && entry.command.payload.spec ? [entry.command.payload.spec] : [],
      );
  const observationAcks = new Map<string, string>();
  const observationKey = (observation: WorkerObservation) =>
    JSON.stringify({ ...observation, observedAt: undefined });
  const pack = (observations: WorkerObservation[], receipts: NodeCommandReceipt[]) => {
    const batch = packNodeEvents(observations, receipts, (assignmentId) =>
      activeSpecs().find((spec) => spec.assignmentId === assignmentId),
    );
    const originals = new Map(receipts.map((receipt) => [receipt.commandId, JSON.stringify(receipt)]));
    return { ...batch, originalReceipts: originals };
  };
  const acknowledge = (batch: ReturnType<typeof pack>) => {
    for (const receipt of batch.receipts) {
      const entry = journal.get(receipt.commandId);
      if (entry && JSON.stringify(entry.receipt) === batch.originalReceipts.get(receipt.commandId))
        journal.save({ ...entry, acknowledged: true });
    }
    for (const observation of batch.originals)
      observationAcks.set(observation.assignmentId, observationKey(observation));
  };
  const observe = async (): Promise<WorkerObservation[]> => {
    const results: WorkerObservation[] = [];
    for (const entry of journal.list()) {
      if (entry.command.kind !== 'start' || entry.state !== 'finished') continue;
      // A missing native Session can still be rebuilding inside this start command.
      // Sampling that gap would publish an interruption before the new Session exists.
      const spec = entry.command.payload.spec;
      if (!spec) continue;
      let observation = await local.observe(spec.assignmentId, spec.placement);
      // The node visits the original Assignment's journal as well, including settled
      // Assignments. Send its recovered receipts only on that Assignment's wire record.
      if (observation.inputs?.some((input) => input.assignmentId !== spec.assignmentId))
        observation = {
          ...observation,
          inputs: observation.inputs.filter((input) => input.assignmentId === spec.assignmentId),
        };
      if (entry.shutdownInterrupted && observation.state === 'stopped')
        observation = {
          ...observation,
          state: 'interrupted',
          report: {
            assignmentId: spec.assignmentId,
            epoch: spec.epoch,
            outcome: 'interrupted',
            text: 'Execution node shut down; Task was not cancelled',
            artifacts: observation.report?.artifacts ?? [],
            session: observation.session,
          },
        };
      results.push(
        !observation.report &&
          !observation.events.length &&
          ['unknown', 'interrupted'].includes(observation.state) &&
          interrupted.has(spec.assignmentId)
          ? interrupted.get(spec.assignmentId)!
          : observation,
      );
    }
    return results;
  };
  const stopping = new Set(journal.list().filter((entry) => entry.command.kind === 'stop')
    .map((entry) => entry.command.assignmentId));
  const execute = async (command: NodeCommand): Promise<NodeCommandReceipt> => {
    if (command.nodeId !== options.nodeId) throw new Error('Command addressed to another node');
    if (!command.assignmentId) throw new Error('Node command requires an Assignment ID');
    const previous = journal.get(command.id);
    if (
      previous &&
      (previous.command.assignmentId !== command.assignmentId || previous.command.kind !== command.kind)
    )
      throw new Error('Node command identity conflicts with its recorded assignment');
    if (
      previous?.state === 'finished' &&
      previous.receipt &&
      !(command.kind === 'stop' && !confirmedWorkerStop(previous.receipt)) &&
      (!['native_reconcile', 'work_control'].includes(command.kind) ||
        (previous.receipt.stage === 'confirmed' && !previous.receipt.error))
    ) {
      if (command.kind !== 'input' || previous.receipt.state !== 'interrupted') return previous.receipt;
      // Additional inputs carry no execution spec. Only the original Assignment's
      // Harness can reconcile a send interrupted between queueing and confirmation.
      const binding = activeSpecs().find((spec) => spec.assignmentId === command.assignmentId);
      if (
        !binding ||
        !enabled.some((harness) => harness === binding.placement.harness) ||
        !local.capabilities(binding.placement).inputConsumption
      )
        return previous.receipt;
    }
    if (previous?.state === 'executing')
      return {
        commandId: command.id,
        assignmentId: command.assignmentId,
        stage: 'accepted',
        scope: 'local_assignment',
        state: 'processing',
      };
    journal.save({ id: command.id, command, state: 'executing' });
    let receipt: NodeCommandReceipt;
    try {
      if (command.kind === 'start') {
        if (!roles.includes('harness') || !command.payload.spec)
          throw new Error('Harness role not available');
        if (
          command.payload.spec.assignmentId !== command.assignmentId ||
          command.payload.spec.placement.nodeId !== options.nodeId
        )
          throw Object.assign(new Error('Assignment is not bound to this Harness node'), {
            code: 'NOT_STARTED',
          });
        try {
          receipt = await local.start(command.payload.spec);
        } catch (error) {
          const warm = command.payload.spec;
          if ((error as { code?: string }).code !== 'SESSION_UNAVAILABLE' || !warm.session) throw error;
          // Previously queued starts can already carry the portable package. A new warm start
          // fetches it only after the native adapter confirms the original Session is gone.
          const rebuilt = warm.recovery
            ? {
                ...warm,
                sessionGeneration: warm.session.contextGeneration + 1,
                session: undefined,
                sessionHasMemory: undefined,
              }
            : await bridgeRequest<AssignmentExecutionSpec>(warm, 'session_recovery', {}).catch((cause) => {
                throw Object.assign(
                  new Error('Could not retrieve context for the missing native Session', { cause }),
                  { code: 'NOT_STARTED' },
                );
              });
          command = { ...command, payload: { ...command.payload, spec: rebuilt } };
          journal.save({ id: command.id, command, state: 'executing' });
          receipt = await local.start(rebuilt);
        }
      } else if (command.kind === 'input') {
        const spec = activeSpecs().find((spec) => spec.assignmentId === command.assignmentId);
        if (!spec || !command.payload.input) throw new Error('Input Assignment is unknown');
        if (stopping.has(command.assignmentId)) {
          // An interrupted send may already have reached the native session. Preserve that uncertainty.
          receipt = previous?.receipt ?? { commandId: command.id, assignmentId: command.assignmentId,
            stage: 'unsupported', scope: 'local_assignment', detail: retainInputForNextAssignment };
        } else receipt = await local.deliverInput(command.assignmentId, spec.placement, command.payload.input);
      } else if (command.kind === 'stop') {
        const spec = activeSpecs().find((spec) => spec.assignmentId === command.assignmentId);
        if (!spec) throw new Error('Stop Assignment is unknown');
        receipt = await local.requestStop(command.assignmentId, spec.placement);
      } else if (command.kind === 'work_control') {
        const spec = activeSpecs().find((spec) => spec.assignmentId === command.assignmentId);
        if (!spec || !command.payload.control || !local.controlWork)
          throw new Error('Managed work control is unavailable');
        const result = await local.controlWork(command.assignmentId, spec.placement, command.payload.control);
        const { work, ...controlReceipt } = result;
        receipt = { ...controlReceipt, ...(work ? { result: { work } } : {}) };
      } else if (command.kind === 'native_reconcile') {
        const spec = activeSpecs().find((spec) => spec.assignmentId === command.assignmentId);
        const input = command.payload.reconciliation;
        if (!spec || !input || !local.reconcileNativeTool)
          throw new Error('Native reconciliation is unavailable');
        receipt = await local.reconcileNativeTool(
          command.assignmentId,
          spec.placement,
          input.toolCallId,
          input.disposition,
        );
        if (receipt.stage === 'confirmed') {
          const observation = await local.observe(command.assignmentId, spec.placement);
          receipt = {
            ...receipt,
            result: {
              observation: {
                assignmentId: observation.assignmentId,
                state: observation.state,
                events: [],
                observedAt: observation.observedAt,
                nativeEffects: observation.nativeEffects ?? observation.report?.nativeEffects ?? [],
              },
            },
          };
        }
      } else {
        if (!roles.includes('tools') || !command.payload.tool || !command.payload.spec)
          throw new Error('Tool role or authorization unavailable');
        const spec = command.payload.spec;
        if (spec.assignmentId !== command.assignmentId || spec.placement.toolNodeId !== options.nodeId)
          throw new Error('Tool command is not bound to this execution node');
        const input = command.payload.tool;
        const writing = input.name === 'write_file';
        if (!['read_file', 'write_file', 'list_files'].includes(input.name))
          throw new Error('Node tool is not supported');
        const allowed = writing ? spec.authorization.writeResources : spec.authorization.readResources;
        const resource = String(input.args.resource ?? allowed[0] ?? '');
        if (!allowed.includes(resource) || !options.resources[resource])
          throw new Error('Node resource is not authorized');
        const result = await executeFileAction(
          {
            kind: input.name as 'read_file' | 'write_file' | 'list_files',
            args: { ...input.args, content: input.args.content ?? input.args.text },
            grant: { expiresAt: Date.now() + 30_000 },
          },
          {
            readRoots: writing ? [] : [options.resources[resource]!],
            writeRoots: writing ? [options.resources[resource]!] : [],
            maximumTransferBytes: MAX_ARTIFACT_BYTES,
          },
        );
        receipt = {
          commandId: command.id,
          assignmentId: command.assignmentId,
          stage: 'confirmed',
          scope: 'local_assignment',
          result,
          effectState: 'succeeded',
        };
      }
      if (receipt.assignmentId !== command.assignmentId)
        throw new Error('Harness receipt belongs to a different assignment');
    } catch (error) {
      const code = (error as { code?: string }).code;
      const knownNotStarted = code === 'NOT_STARTED' || code === 'SESSION_UNAVAILABLE';
      const missingInputSession = command.kind === 'input' && code === 'SESSION_UNAVAILABLE';
      receipt = {
        commandId: command.id,
        assignmentId: command.assignmentId,
        stage: missingInputSession ? 'unsupported'
          : command.kind === 'stop' || (command.kind === 'start' && !knownNotStarted) ? 'accepted' : 'confirmed',
        scope: 'local_assignment',
        state: 'failed',
        ...(missingInputSession ? { detail: code } : {}),
        error: error instanceof Error ? error.message : 'Node command failed',
        ...(command.kind === 'tool' ? { effectState: 'failed' as const } : {}),
      };
      if (command.kind === 'start' && command.payload.spec) {
        const spec = command.payload.spec;
        interrupted.set(spec.assignmentId, {
          assignmentId: spec.assignmentId,
          state: knownNotStarted ? 'failed' : 'unknown',
          events: [],
          observedAt: new Date().toISOString(),
          ...(knownNotStarted
            ? {
                report: {
                  assignmentId: spec.assignmentId,
                  epoch: spec.epoch,
                  outcome: 'failed' as const,
                  text: 'Execution did not start',
                  artifacts: [],
                  error: receipt.error,
                },
              }
            : {}),
        });
      }
    }
    // The reply must carry the transport command identity, not a native adapter's local command ID.
    receipt = { ...receipt, commandId: command.id };
    journal.save({ id: command.id, command, state: 'finished', receipt });
    return receipt;
  };
  let transcriptUpload: Promise<void> | undefined;
  function uploadTranscript(): Promise<void> {
    if (transcriptUpload) return transcriptUpload;
    transcriptUpload = Promise.resolve()
      .then(async () => {
        const page = journal.transcript.page(0);
        if (!page.items.length) return;
        const items = page.items.map(({ assignmentId, cursor: _cursor, harness: _harness, ...activity }) => ({
          assignmentId,
          activity,
        }));
        const reply = await request<{ received: boolean }>('transcript', { items });
        if (reply.received) journal.transcript.acknowledge(page.nextCursor);
      })
      .catch(() => options.onConnectionError?.())
      .finally(() => {
        transcriptUpload = undefined;
      });
    return transcriptUpload;
  }
  const workspaceStop = new AbortController();
  const workspaceSignal = options.signal ? AbortSignal.any([workspaceStop.signal, options.signal]) : workspaceStop.signal;
  const workspace = options.workspaceRoots && workspaceRequestHandler({
    request: nodeRequest, files: workspaceFiles, dataDir: options.dataDir,
  });
  const syncTransport = workspaceSyncHttp((route, init) =>
    nodeRequest(route, { ...init, signal: AbortSignal.any([workspaceSignal, AbortSignal.timeout(300_000)]) }),
  );
  const workspaceSyncing = options.workspaceRoots && runWorkspaceSync(
    new WorkspaceSyncDevice(workspaceFiles, options.dataDir, syncTransport),
    { signal: workspaceSignal, intervalMs: options.workspaceSyncIntervalMs, onError: options.onConnectionError },
  );
  const incoming = new Map<string, Promise<void>>();
  const assignments = new Map<string, Promise<void>>();
  const starting = new Map<string, Promise<void>>();
  let changes = new AbortController();
  function wakePublisher() {
    changes.abort();
    changes = new AbortController();
  }
  function receiveCommand(command: NodeCommand): Promise<void> {
    const running = incoming.get(command.id);
    if (running) return running;
    const id = command.assignmentId;
    if (command.nodeId !== options.nodeId || !id || !command.id)
      throw Error('Invalid execution command identity');
    if (command.kind === 'stop') stopping.add(id);
    const previous = assignments.get(id);
    // A stop waits for native startup, but can interrupt a slow input or tool on that Assignment.
    const predecessor = (command.kind === 'stop' ? starting.get(id) : previous) ?? Promise.resolve();
    const work = predecessor.then(async () => {
      const receipt = await execute(command);
      const entry = journal.get(command.id);
      if (entry?.acknowledged)
        journal.save({ ...entry, receipt, acknowledged: false });
      wakePublisher();
    });
    const settled = Promise.allSettled([previous, work]).then(() => {});
    assignments.set(id, settled);
    if (command.kind === 'start') starting.set(id, settled);
    incoming.set(command.id, work);
    void settled.then(() => {
      if (assignments.get(id) === settled) assignments.delete(id);
      if (starting.get(id) === settled) starting.delete(id);
      if (incoming.get(command.id) === work) incoming.delete(command.id);
    });
    return work;
  }
  const pendingReceipts = (files: boolean) => journal.list().flatMap((entry) =>
    (entry.command.kind === 'tool') === files && entry.receipt && !entry.acknowledged ? [entry.receipt] : [],
  );
  let fileReceiptUpload: Promise<void> | undefined;
  function uploadFileReceipts() {
    if (fileReceiptUpload) return;
    const batch = pack([], pendingReceipts(true));
    if (!batch.receipts.length) return;
    fileReceiptUpload = request('events', { receipts: batch.receipts })
      .then(() => acknowledge(batch))
      .catch(() => options.onConnectionError?.())
      .finally(() => { fileReceiptUpload = undefined; });
  }
  try {
    await runNodeControl({
      hostUrl: options.hostUrl, nodeId: options.nodeId, token: options.token,
      signal: workspaceSignal, onConnectionError: options.onConnectionError,
      command: receiveCommand,
      fileCommand: async (id) => {
        const response = await nodeRequest('file-commands/' + encodeURIComponent(id), { method: 'GET' });
        const command = await response.json() as NodeCommand;
        if (command.id !== id || command.kind !== 'tool') throw Error('File command identity mismatch');
        await receiveCommand(command);
      },
      workspace: async (request) => {
        if (!workspace) throw Error('Workspace not available on this node');
        await workspace.handle(request);
      },
      connected: async (exchange, connection) => {
        const failed = new AbortController();
        const connected = AbortSignal.any([connection, failed.signal]);
        publishedCatalog = undefined;
        const heartbeat = async (first: boolean) => {
          const batch = pack([], first ? pendingReceipts(false) : []);
          const discovered = discovery?.snapshot();
          const catalogVersion = discovered?.length
            ? JSON.stringify([catalogRefreshId, ...discovered.map((entry) => entry.checkedAt)])
            : undefined;
          const harnesses = roles.includes('harness') ? availableWorkerHarnesses(enabled, discovered ?? []) : [];
          const body = {
            ...(catalogVersion && catalogVersion !== publishedCatalog ? { workerCatalog: discovered, catalogRefreshId } : {}),
            bootId, receipts: batch.receipts, roles, resources: Object.keys(options.resources),
            ...workerNodeAdvertisement(options.nodeId, local, harnesses, { pi: agentProfiles, dsh: options.dshProfiles }),
          } satisfies NodeHeartbeat & { roles: typeof roles; resources: string[]; harnesses: NativeWorkerHarness[] };
          const response = await exchange('heartbeat', body, !!workspace);
          if (catalogVersion) publishedCatalog = catalogVersion;
          if (response.refreshCatalog && response.refreshCatalog !== catalogRefreshId) refreshCatalog(response.refreshCatalog);
          acknowledge(batch);
        };
        await heartbeat(true);
        // Presence must stay current even when a Harness observation or transcript upload is slow.
        const keepAlive = async () => {
          while (!connected.aborted) {
            await delay(5_000, undefined, { signal: connected }).catch(() => {});
            if (!connected.aborted) await heartbeat(false);
          }
        };
        const publishChanges = async () => {
          while (!connected.aborted) {
            const changed = changes.signal;
            void uploadTranscript();
            uploadFileReceipts();
            const observations = (await observe()).filter(
              (observation) => observationAcks.get(observation.assignmentId) !== observationKey(observation),
            );
            const batch = pack(observations, pendingReceipts(false));
            if (batch.observations.length || batch.receipts.length) {
              await exchange('events', { observations: batch.observations, receipts: batch.receipts });
              acknowledge(batch);
            }
            await delay(options.pollIntervalMs ?? 500, undefined, {
              signal: AbortSignal.any([connected, changed]),
            }).catch(() => {});
          }
        };
        const publishers = [keepAlive(), publishChanges()];
        try {
          await Promise.all(publishers);
        } finally {
          failed.abort();
          await Promise.allSettled(publishers);
        }
      },
    });
  } finally {
    workspaceStop.abort();
    await workspace?.close();
    await workspaceSyncing;
    await fileReceiptUpload;
    if (closeOwned) {
      for (const spec of activeSpecs()) {
        const observation = await local.observe(spec.assignmentId, spec.placement);
        if (['starting', 'running'].includes(observation.state)) {
          const entry = journal
            .list()
            .find(
              (entry) => entry.command.kind === 'start' && entry.command.assignmentId === spec.assignmentId,
            );
          if (entry) journal.save({ ...entry, shutdownInterrupted: true });
        }
      }
      await closeOwned();
    }
    try {
      const batch = pack(
        (await observe()).filter(
          (observation) => observationAcks.get(observation.assignmentId) !== observationKey(observation),
        ),
        journal.list().flatMap((entry) => (entry.receipt && !entry.acknowledged ? [entry.receipt] : [])),
      );
      await request('events', { observations: batch.observations, receipts: batch.receipts });
      acknowledge(batch);
    } catch {
      /* Local journal preserves facts for a later restart. */
    }
    await transcriptUpload;
    await uploadTranscript();
    journal.close();
    await release();
  }
}
