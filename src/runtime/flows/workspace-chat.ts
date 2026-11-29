import { z } from 'zod';
import type { CoordinatorService } from '../../kernel/coordinator/index.js';
import type { Information } from '../../kernel/information/index.js';
import type { Repository, UnitOfWork } from '../../kernel/shared/ports.js';
import type { Task } from '../../kernel/tasks/types.js';
import { portableWorkspacePath } from '../../kernel/workspaces/index.js';
import type { WorkspaceFlow } from './workspaces.js';
import type { WorkspaceSyncFlow } from './workspace-sync.js';

export interface WorkspaceReply {
  id: string;
  at: string;
  threadId: string;
  text: string;
  taskId?: string;
  workspaceId?: string;
  file?: { workspaceId: string; path: string; version: string; revision?: number };
  entries?: string[];
  artifact?: { id: string; name: string };
  needsClarification?: boolean;
  offeredRevision?: number;
  offeredFilePath?: string;
}
const path = z.string().min(1).max(4096);
const target = { workspaceId: z.string().min(1), taskId: z.string().optional(), path };
const revision = z.number().int().positive().optional();
// 文件所在位置由中控定位；快照和实时文件的选择以主人的请求为准。
function snapshotRequest(text: string): number | 'latest' | 'historical' | undefined {
  if (/(?:不要|不用|别用|排除)[^，。；\n]{0,8}(?:快照|云端|同步版)|\b(?:not|skip) (?:the )?(?:snapshot|synced copy)\b/i.test(text)) return;
  if (!/快照|已同步|同步到云端|同步(?:的|过的)?(?:那份|副本|版本)|云端.{0,6}(?:版|副本)|云上.{0,4}(?:版|副本)|\b(?:snapshot|synced (?:copy|version))\b/i.test(text)) return;
  const numbered = /(?:第\s*(\d+)\s*版|(?:版本|修订|revision|version)\s*[#号]?\s*(\d+))/i.exec(text);
  if (numbered) return Number(numbered[1] ?? numbered[2]);
  if (/上[一周次]|前一|第[〇零一二两三四五六七八九十百]+版|指定修订|previous|older/i.test(text)) return 'historical';
  return 'latest';
}
const response = z.discriminatedUnion('action', [
  z.object({ action: z.literal('ordinary') }),
  z.object({ action: z.literal('location'), taskId: z.string().min(1) }),
  z.object({ action: z.literal('delivered'), taskId: z.string().min(1), artifactId: z.string().min(1) }),
  z.object({ action: z.literal('clarify'), question: z.string().min(1).max(1200) }),
  z.object({ action: z.literal('list'), ...target, revision }),
  z.object({ action: z.literal('get'), ...target, revision }),
  z.object({
    action: z.literal('write'),
    ...target,
    text: z.string().min(1).max(64000),
    version: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
]);
function mightConcernFiles(text: string) {
  return (
    /工作区|workspace|草稿|文稿|稿件|附件|文件|目录|上次.{0,10}那份|上周.{0,10}那份|正式.{0,14}[份版]|交付.{0,8}版|那一?版|folder|directory|file|draft|\.[a-z0-9]{1,6}\b/i.test(
      text,
    ) &&
    /取|找|发|给我|拿|看|打开|列出|下载|放入|放进|保存|存入|写入|放到|put|list|show|open|send|fetch|download|save|get|find/i.test(
      text,
    )
  );
}
function requestsNewWork(text: string) {
  return (
    /(?:请|帮我|这项工作[：:]|工作区(?:里|中|内)?)[^。！？\n]{0,24}(?:创作|撰写|编写|写[一两三几][句段篇份封首]|拟定|分析|实现|制作|起草)|(?:create|draft|compose|implement|generate) (?:a new|a short|an? original) /i.test(
      text,
    ) && !/(?:上次|之前|先前|已经|上周).{0,20}(?:创作|撰写|编写|写[一两三几][句段篇份封首]|起草)/.test(text)
  );
}

function asksForExecutionLocation(info: Information) {
  const text = info.text;
  // The workspace registry answers where an identified or past assignment ran.
  // A general question about Workers and nodes belongs to the Router's live status view.
  const pastAssignment = /上次|上回|上周|之前|先前|当时|曾经|曾在|那次|历史派工|(?:执行|运行|派工|工作)过|用(?:过|了)(?:哪|什么)|\b(?:previous(?:ly)?|earlier|last (?:time|week|assignment)|ran|was used)\b/i.test(text);
  return (Boolean(info.taskRef) || pastAssignment)
    && /(?:哪|什么|列出|查询|查看|where|which).{0,24}(?:设备|机器|电脑|节点|目录|会话|worker|agent|session|machine|workspace)|(?:目录|执行位置|设备|机器|会话|session|workspace|worker|agent).{0,12}(?:在哪|是什么|was used)/i.test(text);
}

function namedDownload(text: string, entries: { path: string; kind: string }[]) {
  if (!/下载|取回|拿回|\b(?:download|fetch)\b/i.test(text) ||
      /列出|浏览|列表|不要|不用|不必|先别|已交付|当时.{0,8}交付|\b(?:list|browse|instead of|without|not)\b/i.test(text)) return;
  const words = ' ' + text.replace(/[\s"'“”‘’「」『』《》，。！？、：；（）(),!?;:]+/gu, ' ') + ' ';
  const named = entries.filter(entry => entry.kind === 'file' && words.includes(' ' + entry.path + ' '));
  if (named.length !== 1) return;
  const path = named[0]!.path;
  // A second path, including one outside this listing, leaves the requested download ambiguous.
  if (!/[/\\]|\.[\p{L}\p{N}]/u.test(words.replaceAll(' ' + path + ' ', ' '))) return path;
}

export class WorkspaceChat {
  constructor(
    private readonly options: {
      flow: WorkspaceFlow;
      snapshots: Pick<WorkspaceSyncFlow, 'current' | 'entriesAt' | 'fileAt'>;
      coordinator: CoordinatorService;
      replies: Repository<WorkspaceReply>;
      uow: UnitOfWork;
      ownerId: string;
      agentId: string;
      tasks(): Task[];
      previousMessage(info: Information): Information | undefined;
      delivered(taskId: string): { id: string; name: string; replyId?: string; at: string }[];
      scope(info: Information): string;
      fingerprint(info: Information): string;
      complete(info: Information, text: string): void;
    },
  ) {}

  candidate(info: Information): boolean {
    const o = this.options;
    if (
      !info.principal.verified ||
      info.principal.kind !== 'owner' ||
      info.actorId !== o.ownerId ||
      info.kind !== 'message' ||
      info.location.kind !== 'direct' ||
      info.parentInformationId ||
      info.clarificationRef ||
      info.location.audienceIds.some((id) => id !== o.ownerId && id !== o.agentId)
    )
      return false;
    return (
      o.coordinator.enabled &&
      !requestsNewWork(info.text) &&
      (mightConcernFiles(info.text) || asksForExecutionLocation(info) ||
        !!o.replies
          .list()
          .filter((reply) => reply.threadId === info.threadId)
          .at(-1)?.needsClarification)
    );
  }

  async handle(info: Information, isCurrent: () => boolean): Promise<boolean> {
    const o = this.options;
    const existing = o.replies.get(info.id);
    if (existing) return true;
    const previous = o.replies
      .list()
      .filter((r) => r.threadId === info.threadId)
      .at(-1);
    const workspaces = o.flow.list();
    const histories = o
      .tasks()
      .filter((t) => t.requesterId === o.ownerId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const locationQuery = asksForExecutionLocation(info);
    const tasks = histories
      .filter((task) => !info.taskRef || task.id === info.taskRef)
      .map((task) => ({
        id: task.id,
        title: task.title,
        goal: task.goal.slice(0, 280),
        delivered: o.delivered(task.id),
        bindings: o.flow
          .bindings(task.id)
          .filter((b) => b.confirmed)
          .map((b) => ({ workspaceId: b.workspaceId, files: b.files })),
      }))
      .filter((t) => t.bindings.length || t.delivered.length || locationQuery);
    if (!workspaces.length && !tasks.length) return false;
    const locations = workspaces.map((w) => ({
      id: w.id, name: w.name, nodeId: w.nodeId, online: w.online,
      latestSyncedRevision: o.snapshots.current(w)?.revision || undefined,
    }));
    const allowed = new Set(locations.map((w) => w.id));
    const requestedCopy = snapshotRequest(info.text);
    const acceptsOffer = previous?.needsClarification && previous.offeredRevision &&
      (!info.taskRef || info.taskRef === previous.taskId) &&
      /^(?:好(?:的)?|可以|行|yes|ok|(?:好[，,\s]*)?(?:就)?(?:用|发|拿|要)(?:它|那份|这份|那个版本|这个版本))[。.!！]?$/i.test(info.text.trim()) &&
      o.previousMessage(info)?.id === previous.id;
    const readRevision = (workspaceId: string, proposed?: number) => {
      if (typeof requestedCopy === 'number') return requestedCopy;
      if (requestedCopy === 'historical') {
        if (!proposed) throw new Error('请指定要查看的云端版本号');
        return proposed;
      }
      if (requestedCopy === 'latest') {
        const latest = locations.find(location => location.id === workspaceId)?.latestSyncedRevision;
        if (!latest) throw new Error('这个工作区尚无已同步版本');
        return latest;
      }
      if (acceptsOffer && previous.workspaceId === workspaceId) return previous.offeredRevision;
    };
    const listing = async (workspaceId: string, relative: string, proposed?: number) => {
      if (!allowed.has(workspaceId)) throw new Error('未知工作区');
      const revision = readRevision(workspaceId, proposed);
      if (revision !== undefined) return o.snapshots.entriesAt(workspaceId, revision, relative);
      return o.flow.execute(workspaceId, { kind: 'list', path: portableWorkspacePath(relative) });
    };
    const acceptedFile = acceptsOffer && previous.workspaceId && previous.offeredFilePath
      ? { action: 'get', workspaceId: previous.workspaceId, taskId: previous.taskId, path: previous.offeredFilePath, revision: previous.offeredRevision }
      : undefined;
    const answer = acceptedFile ? undefined : await o.coordinator.run({
      kind: 'routing',
      operation: 'routing',
      key: 'workspace:' + info.id,
      scopeKey: o.scope(info),
      fingerprint: o.fingerprint(info),
      currentFingerprint: () => o.fingerprint(info),
      isRequestCurrent: isCurrent,
      access: {
        contextId: 'workspace:' + info.id,
        principal: info.principal,
        audienceIds: info.location.audienceIds,
      },
      systemPrompt:
        '主人索取或下载单个文件用 get；路径不明时先调用 list_workspace 定位，再交付文件。只有主人请求浏览目录才用 list 作最终答复。' +
        '主人要求云端已同步文件或目录时，用 get 或 list 并填工作区的 latestSyncedRevision；指定历史版本时填指定的 revision。查快照目录也传 revision。要求设备当前内容时不填 revision。' +
        '主人查询某项工作实际由哪个 Worker 在哪些设备、目录、原生会话执行时，选择 location 和历史任务的 taskId。中控将直接查派工记录回答。' +
        '询问当前各 Worker 的运行状态、模型配置、上下文用量或账户配额时返回 ordinary，交给主会话的运行状态查询。' +
        '你是主人的 X-Agent 中控。辨认本次是否要查看、取回已有文件，或把主人逐字给出的材料放入已登记目录。创作、分析、编辑、生成后再交付都返回 ordinary 给已有任务流程。主人要当时正式交付给他的附件时，用 delivered 返回对应任务和已交付附件编号。要当前草稿时用 get；请求提到某项工作时必须提供其 taskId，按真实文件证据定位。路径不明可调用 list_workspace。没有充分依据时 clarify，列出候选及设备，不要推测共享目录里的文件属于哪个任务。仅当主人明确指定目录、文件名和要保存的原文时 write。返回符合 schema 的 JSON。',
      prompt: {
        request: info.text,
        taskRef: info.taskRef,
        previous,
        workspaces: locations,
        tasks,
        schema: z.toJSONSchema(response),
      },
      tools: [
        {
          name: 'list_workspace',
          description: '在主人获准的工作区内定位文件或浏览目录。传 workspaceId 和目录 path，当前目录省略 revision，历史目录传已同步的版本号。返回至多 100 项。',
          schema: {
            type: 'object',
            properties: { workspaceId: { type: 'string' }, path: { type: 'string' }, revision: { type: 'integer', minimum: 1 } },
            required: ['workspaceId', 'path'],
            additionalProperties: false,
          },
          execute: async (input) => {
            const result = await listing(String(input.workspaceId), String(input.path), revision.parse(input.revision));
            return result.entries?.slice(0, 100);
          },
        },
      ],
    }).catch(error => {
      if (isCurrent()) throw error;
      return undefined;
    });
    if (!isCurrent()) return true;
    let decision: unknown = acceptedFile;
    try {
      if (answer) decision = JSON.parse(answer.text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ''));
    } catch {
      /* No verified location can be used from an unstructured answer. */
    }
    const parsed = response.safeParse(decision);
    const choice = parsed.success
      ? parsed.data
      : {
          action: 'clarify' as const,
          question: '这次未能确定要取的资源。请说明是哪个工作区里的当前文件，还是某项工作曾交付的附件。',
        };
    if (choice.action === 'ordinary') {
      if (previous?.needsClarification) o.replies.save({ ...previous, needsClarification: false });
      return false;
    }
    const reply: WorkspaceReply = {
      id: info.id,
      threadId: info.threadId,
      at: new Date().toISOString(),
      text: '',
      taskId: info.taskRef,
    };
    try {
      if (choice.action === 'clarify') {
        reply.text = choice.question;
        reply.needsClarification = true;
      } else if (choice.action === 'location') {
        const selected = histories.find(task => task.id === (info.taskRef ?? choice.taskId));
        if (!selected) throw new Error('无法核实要查询的主人任务');
        const bindings = o.flow.bindings(selected.id);
        const latest = bindings.filter(binding => binding.confirmed).at(-1);
        const current = latest && workspaces.find(workspace => workspace.id === latest.workspaceId);
        reply.taskId = selected.id;
        reply.text = [
          '任务 ' + selected.id + (selected.workerId ? '，逻辑 Worker ' + selected.workerId : ''),
          ...(bindings.length ? bindings.map(binding => [
            '派工 ' + binding.assignmentId + ' · ' + binding.harness + ' · ' + binding.nodeId,
            binding.confirmed ? '实际工作目录：' + binding.rootPath : '实际工作目录尚未确认',
            binding.sessionRef ? '原生会话：' + binding.sessionRef : '原生会话尚未确认',
          ].join('\n')) : ['尚无可核对的派工执行记录。']),
          ...(current ? ['最近确认的工作区当前登记在 ' + current.nodeId + '：' + current.rootPath] : []),
        ].join('\n\n');
      } else if (choice.action === 'delivered') {
        const attached = tasks
          .find((task) => task.id === choice.taskId)
          ?.delivered.find((file) => file.id === choice.artifactId);
        if (!attached) throw new Error('无法核实主人曾收到这个任务的这份附件');
        reply.taskId = choice.taskId;
        reply.artifact = { id: attached.id, name: attached.name };
        reply.text = '已找到当时正式交付的附件 ' + attached.name + '。';
      } else {
        if (!allowed.has(choice.workspaceId)) throw new Error('工作区未登记');
        const workspace = workspaces.find((w) => w.id === choice.workspaceId)!;
        const selectedPath = portableWorkspacePath(choice.path);
        const taskId = info.taskRef ?? choice.taskId;
        const selectedTask = tasks.find((t) => t.id === taskId);
        if (taskId && !selectedTask?.bindings.some((b) => b.workspaceId === workspace.id))
          throw new Error('指定任务没有在此工作区运行的确认记录');
        reply.taskId = taskId;
        reply.workspaceId = workspace.id;
        const requestedRevision = choice.action === 'write' ? undefined : readRevision(workspace.id, choice.revision);
        const directory = choice.action === 'list' ? await listing(workspace.id, selectedPath, requestedRevision) : undefined;
        if (directory && !isCurrent()) return true;
        const download = directory && namedDownload(info.text, directory.entries ?? []);
        const filePath = download ?? selectedPath;
        if (choice.action === 'list' && !download) {
          reply.entries = directory?.entries?.map((e) => e.path) ?? [];
          reply.text =
            workspace.name +
            '（' +
            (requestedRevision ? '云端已同步版本 ' + requestedRevision : workspace.nodeId) +
            '） / ' +
            filePath +
            '，共 ' +
            reply.entries.length +
            ' 项。';
        } else if (choice.action === 'write') {
          if (
            !info.text.includes(choice.text) ||
            !info.text.includes(filePath.split('/').at(-1)!) ||
            !/(?:保存|存入|写入|放入|放进|放到|上传|save|put|write)/i.test(info.text)
          )
            throw new Error('请明确要写入的文件名和原文');
          const result = await o.flow.execute(
            workspace.id,
            {
              kind: 'write',
              path: filePath,
              version: choice.version,
              data: Buffer.from(choice.text).toString('base64'),
            },
            'chat:' + info.id,
          );
          reply.text = '已保存 ' + filePath + '（' + workspace.nodeId + '）。';
          if (result.version)
            reply.file = { workspaceId: workspace.id, path: filePath, version: result.version };
        } else {
          const evidence = selectedTask?.bindings
            .filter((b) => b.workspaceId === workspace.id)
            .flatMap((b) => b.files)
            .filter((f) => f.path === filePath)
            .sort((a, b) => b.at.localeCompare(a.at))[0];
          const named = info.text.includes(filePath) || acceptedFile?.path === filePath;
          if (!evidence && !named && workspace.kind === 'registered') {
            reply.entries =
              (await listing(workspace.id, filePath.split('/').slice(0, -1).join('/') || '.', requestedRevision)).entries?.map(
                (e) => e.path,
              ) ?? [];
            reply.text = '在共享工作区找到了候选文件，但没有记录证明它由这项工作生成。请指定要取的文件名。';
            reply.needsClarification = true;
          } else if (requestedRevision !== undefined) {
            const file = o.snapshots.fileAt(workspace.id, requestedRevision, filePath);
            if (evidence?.version && file.hash !== evidence.version && !named)
              throw new Error('快照文件与任务记录的版本不同，请核对文件名。');
            reply.file = { workspaceId: workspace.id, path: filePath, version: file.hash, revision: requestedRevision };
            reply.text = '已找到 ' + workspace.name + ' 的云端已同步版本 ' + requestedRevision + ' 中的 ' + filePath + '。';
          } else {
            const result = await o.flow.execute(workspace.id, { kind: 'stat', path: filePath });
            if (result.type !== 'file' || !result.version) throw new Error('所选路径不是可下载的普通文件');
            const changed = !!evidence?.version && result.version !== evidence.version;
            if (changed && !named)
              throw new Error('当前文件已变更，与当时记录的写入版本不符；若要获取当前版本，请指定文件名。');
            reply.file = { workspaceId: workspace.id, path: filePath, version: result.version };
            reply.text =
              '已找到 ' +
              filePath +
              '，位于 ' +
              workspace.name +
              '（' +
              workspace.nodeId +
              '）。' +
              (changed
                ? '文件内容已变更，这次提供目录中的当前版本。'
                : evidence?.kind === 'written' && evidence.version
                  ? '当前内容与这次派工写入的版本一致。'
                  : evidence?.kind === 'written'
                    ? '这次派工曾写入该路径，本次提供当前文件。'
                    : evidence
                      ? '这份文件已登记为任务材料。'
                      : '依据是工作区中当前可核实的文件。');
          }
        }
      }
    } catch (error) {
      reply.text = '本次工作区请求未完成。' + (error instanceof Error ? error.message : '无法核对文件状态');
      if (error && typeof error === 'object' && 'code' in error && error.code === 'WORKSPACE_NODE_OFFLINE') {
        if (choice.action === 'get' || choice.action === 'list') {
          const saved = locations.find(w => w.id === reply.workspaceId)?.latestSyncedRevision;
          const path = portableWorkspacePath(choice.path);
          const named = choice.action === 'get' && info.text.includes(path);
          reply.offeredRevision = saved;
          if (named && saved) reply.offeredFilePath = path;
          reply.text = '工作区所在设备当前离线，暂时无法读取实时文件。' +
            (saved ? '可向我索取云端已同步版本 ' + saved + (named ? ' 中的 ' + path : '') + '。' : '这个工作区尚无已同步版本。');
          reply.needsClarification = !!saved;
        } else {
          reply.text = '工作区所在设备当前离线，恢复连接后才能向该目录写入。';
        }
      }
    }
    o.uow.run(() => {
      if (!isCurrent()) return;
      if (choice.action === 'write' && reply.taskId && reply.file)
        o.flow.recordInput(reply.taskId, reply.file);
      o.replies.save(reply);
      o.complete(info, reply.text);
    });
    return true;
  }
}
