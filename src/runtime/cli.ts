import { pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { nativeWorkerHarnesses, type NativeWorkerHarness } from '../kernel/shared/worker-preset.js';
import { isTextArtifact } from '../kernel/execution/contracts.js';
import { cliOwnerKey, localControlAddress } from './owner-access.js';

const help = `X-Agent 个人助手

本机直接连接已启动的 Host。远程连接使用 X_AGENT_URL 和 X_AGENT_TOKEN。

  status | tasks | assignments | decisions | followups | nodes | peers | channels | policies | feedback
  feedback-read <提示编号>
  message <内容> [任务编号]
  task-create <目标> [pi|dsh|codex|claude] [Profile编号] [设备编号]
  worker-presets | worker-refresh <设备编号> | task-preset <目标> <预设编号>
  task <任务编号>
  input <任务编号> <补充内容>
  context <任务编号> <参考内容> [话题编号]
  routing [信息编号] | routing-retry <信息编号>
  stop | resume | accept <任务编号>
  decision <决定编号> approve|reject [答复]
  requirements <任务编号> <中控任务目标> [发给 Worker 的补充说明]
  migrate <任务编号> <设备编号> [工具设备编号]
  native-reconcile <任务编号> <派工编号> <工具调用编号> completed|not_executed [核对说明]
  work <任务编号> | input-receipts <任务编号>
  work-stop <任务编号> <派工编号> <工作编号>
  work-input <任务编号> <派工编号> <子Agent编号> <补充内容>
  work-handoff <任务编号> <派工编号> <工作编号> <明确移交的原因>
  work-reattach <任务编号> <派工编号> <工作编号>
  work-reconcile <任务编号> <派工编号> <工作编号> completed|not_executed <核对说明>
  delegate <任务编号> <个体编号> <目标> [required]
  followup <任务编号> <接收者编号> <内容> [ISO 时间] [须仍待答的问题编号]
  memory | learn <名称> <内容> [主体编号] | forget <名称> | recall <查询>
  candidate <学习编号> approve|reject
  disclosure <披露编号> approve
  disclosure-replace <披露编号> <按当前事实审核后的正文>
  clarifications | clarify <澄清编号> <答复>
  rebuild-memory
  peer-add <编号> human|agent [通信地址]
    令牌从 X_AGENT_PEER_TOKEN / X_AGENT_PEER_OUTGOING_TOKEN 读取
  channel <个体编号> [close]
  node-add <编号> <tools,harness> <资源,列表> [pi]
    令牌从 X_AGENT_NODE_TOKEN 读取
  policy <个体编号> <request_task|supply_input|read_context|disclose|retain> <allow|ask|deny>
  observe <files|http|timer> <资源或主题> <间隔秒数> <长期指令>
  artifact <产物编号> [保存路径]（二进制文件须指定路径）

包含空格的内容请加引号。所有任务操作都由中控处理。
`;

export interface CliOptions {
  env?: NodeJS.ProcessEnv;
  http?: typeof fetch;
  write?: (text: string) => void;
}

/** A thin authenticated HTTP client; the CLI owns no task or execution state. */
export async function runRuntimeCli(args: string[], options: CliOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const write = options.write ?? ((text) => process.stdout.write(text + '\n'));
  const http = options.http ?? fetch;
  const [command, ...values] = args;
  if (!command || ['help', '--help', '-h'].includes(command)) {
    write(help);
    return;
  }
  const localHost = localControlAddress(env.X_AGENT_HOST) ?? '127.0.0.1';
  const base = new URL(env.X_AGENT_URL ?? `http://${localHost === '::1' ? '[::1]' : localHost}:${env.X_AGENT_NEXT_PORT ?? 4312}`);
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error('Invalid X_AGENT_URL');
  const token = cliOwnerKey(env, base);
  const encoded = (index: number) => encodeURIComponent(required(index));
  const required = (index: number) => {
    const value = values[index];
    if (!value?.trim()) throw new Error('缺少参数。运行 help 查看用法。');
    return value;
  };
  const approval = (index: number) => {
    const value = required(index);
    if (!['approve', 'reject'].includes(value)) throw new Error('请选择 approve 或 reject');
    return value === 'approve';
  };
  const strings = (value: string) =>
    value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
  const requestResponse = async (path: string, body?: unknown, method?: string) => {
    const response = await http(new URL(path, base), {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
      redirect: 'error',
    });
    if (!response.ok) {
      let reason = `请求失败 (${response.status})`;
      try {
        const body = (await response.json()) as { error?: string };
        reason = body.error ?? reason;
      } catch {
        /* No body is required to identify a transport failure. */
      }
      throw new Error(reason);
    }
    return response;
  };
  const request = async (path: string, body?: unknown, method?: string): Promise<unknown> =>
    (await requestResponse(path, body, method)).json();
  let result: unknown;
  const lists: Record<string, string> = {
    status: 'snapshot',
    tasks: 'tasks',
    assignments: 'assignments',
    decisions: 'decisions',
    clarifications: 'clarifications',
    followups: 'followups',
    nodes: 'nodes',
    'worker-presets': 'worker-presets',
    peers: 'peers',
    channels: 'channels',
    policies: 'policies',
    memory: 'memory',
    records: 'events',
    feedback: 'feedback',
  };
  if (lists[command]) result = await request('/v1/' + lists[command]);
  else
    switch (command) {
      case 'feedback-read':
        result = await request('/v1/feedback/' + encoded(0) + '/read', {});
        break;
      case 'clarify':
        result = await request('/v1/clarifications/' + encoded(0) + '/reply', { text: required(1) });
        break;
      case 'disclosure-replace':
        result = await request('/v1/disclosures/' + encoded(0) + '/replace', {
          text: required(1),
          direct: true,
        });
        break;
      case 'message':
        result = await request('/v1/messages', {
          text: required(0),
          ...(values[1] ? { taskId: values[1], followup: true } : {}),
        });
        break;
      case 'task':
        result = await request('/v1/tasks/' + encoded(0));
        break;
      case 'context':
        result = await request('/v1/tasks/' + encoded(0) + '/context', {
          text: required(1),
          sourceId: randomUUID(),
          ...(values[2] ? { threadId: values[2] } : {}),
        });
        break;
      case 'routing':
        result = await request('/v1/routing' + (values[0] ? '?informationId=' + encoded(0) : ''));
        break;
      case 'routing-retry':
        result = await request('/v1/information/' + encoded(0) + '/retry', {});
        break;
      case 'task-create': {
        const harness = values[1];
        if (harness && !nativeWorkerHarnesses.includes(harness as NativeWorkerHarness))
          throw new Error('Harness 请选择 ' + nativeWorkerHarnesses.join('、'));
        result = await request('/v1/tasks', {
          text: required(0),
          sourceId: randomUUID(),
          ...(harness ? { harness } : {}),
          ...(values[2] ? { agentProfileId: values[2] } : {}),
          ...(values[3] ? { nodeId: values[3] } : {}),
        });
        break;
      }
      case 'task-preset':
        result = await request('/v1/tasks', {
          text: required(0),
          presetId: required(1),
          sourceId: randomUUID(),
        });
        break;
      case 'worker-refresh':
        result = await request('/v1/nodes/' + encoded(0) + '/worker-catalog/refresh', {});
        break;
      case 'work':
      case 'input-receipts': {
        const task = (await request('/v1/tasks/' + encoded(0))) as {
          work?: unknown[];
          inputReceipts?: unknown[];
        };
        result = command === 'work' ? (task.work ?? []) : (task.inputReceipts ?? []);
        break;
      }
      case 'work-stop':
      case 'work-input':
      case 'work-handoff':
      case 'work-reattach':
      case 'work-reconcile': {
        const action = command.slice('work-'.length);
        const path =
          '/v1/tasks/' + encoded(0) + '/assignments/' + encoded(1) + '/work/' + encoded(2) + '/control';
        let body: Record<string, unknown> = { action };
        if (action === 'input') body.input = { id: randomUUID(), text: required(3) };
        if (action === 'handoff') body.summary = required(3);
        if (action === 'reconcile') {
          const disposition = required(3);
          if (!['completed', 'not_executed'].includes(disposition))
            throw new Error('请先核对实际结果，再选择 completed 或 not_executed');
          body = { ...body, disposition, summary: required(4) };
        }
        result = await request(path, body);
        break;
      }
      case 'input':
        result = await request('/v1/tasks/' + encoded(0) + '/input', { text: required(1) });
        break;
      case 'stop':
      case 'resume':
      case 'accept':
        result = await request('/v1/tasks/' + encoded(0) + '/' + command, {});
        break;
      case 'decision':
        result = await request('/v1/decisions/' + encoded(0), {
          approved: approval(1),
          ...(values[2] ? { response: values[2] } : {}),
        });
        break;
      case 'migrate':
        result = await request('/v1/tasks/' + encoded(0) + '/migrate', {
          nodeId: required(1),
          ...(values[2] ? { toolNodeId: values[2] } : {}),
        });
        break;
      case 'native-reconcile': {
        const disposition = required(3);
        if (disposition !== 'completed' && disposition !== 'not_executed')
          throw new Error('请先核实实际动作，再选择 completed 或 not_executed');
        result = await request(
          '/v1/tasks/' +
            encoded(0) +
            '/assignments/' +
            encoded(1) +
            '/native-effects/' +
            encoded(2) +
            '/reconcile',
          {
            disposition,
            ...(values[4] ? { summary: values[4] } : {}),
          },
        );
        break;
      }
      case 'delegate':
        result = await request('/v1/tasks/' + encoded(0) + '/delegate', {
          peerId: required(1),
          goal: required(2),
          required: values[3] === 'required',
        });
        break;
      case 'followup':
        result = await request('/v1/tasks/' + encoded(0) + '/followups', {
          recipientId: required(1),
          text: required(2),
          ...(values[3] ? { dueAt: values[3] } : {}),
          ...(values[4] ? { decisionId: values[4] } : {}),
        });
        break;
      case 'learn':
        result = await request('/v1/memory', {
          key: required(0),
          text: required(1),
          ...(values[2] ? { subjectId: values[2] } : {}),
        });
        break;
      case 'forget':
        result = await request('/v1/memory/' + encoded(0), undefined, 'DELETE');
        break;
      case 'recall':
        result = await request('/v1/memory/recall', { query: required(0) });
        break;
      case 'candidate':
        result = await request('/v1/memory/candidates/' + encoded(0) + '/resolve', { approved: approval(1) });
        break;
      case 'disclosure':
        if (required(1) !== 'approve') throw new Error('披露确认需要 approve');
        result = await request('/v1/disclosures/' + encoded(0) + '/approve', {});
        break;
      case 'rebuild-memory':
        result = await request('/v1/memory/rebuild', {});
        break;
      case 'peer-add': {
        const kind = required(1);
        if (!['human', 'agent'].includes(kind)) throw new Error('个体类型请选择 human 或 agent');
        result = await request('/v1/peers', {
          id: required(0),
          kind,
          ...(values[2] ? { endpoint: values[2] } : {}),
          ...(env.X_AGENT_PEER_TOKEN ? { token: env.X_AGENT_PEER_TOKEN } : {}),
          ...(env.X_AGENT_PEER_OUTGOING_TOKEN ? { outgoingToken: env.X_AGENT_PEER_OUTGOING_TOKEN } : {}),
        });
        break;
      }
      case 'channel':
        result = await request('/v1/channels/' + encoded(0), { close: values[1] === 'close' });
        break;
      case 'node-add':
        if (!env.X_AGENT_NODE_TOKEN) throw new Error('请设置该设备的 X_AGENT_NODE_TOKEN');
        result = await request('/v1/nodes', {
          id: required(0),
          token: env.X_AGENT_NODE_TOKEN,
          roles: strings(required(1)),
          resources: strings(required(2)),
          harnesses: strings(values[3] ?? 'pi'),
        });
        break;
      case 'policy':
        result = await request('/v1/policies', {
          principalId: required(0),
          action: required(1),
          effect: required(2),
        });
        break;
      case 'observe':
        result = await request('/v1/observations', {
          kind: required(0),
          resource: required(1),
          intervalMs: Number(required(2)) * 1000,
          instruction: required(3),
          enabled: true,
        });
        break;
      case 'requirements':
        result = await request('/v1/tasks/' + encoded(0) + '/requirements', {
          goal: required(1),
          ...(values[2] ? { response: values[2] } : {}),
        });
        break;
      case 'artifact': {
        const response = await requestResponse('/v1/artifacts/' + encoded(0));
        if (values[1]) {
          await writeFile(values[1], new Uint8Array(await response.arrayBuffer()));
          write('已保存至 ' + values[1]);
          return;
        }
        if (!isTextArtifact(response.headers.get('content-type') ?? '')) {
          await response.body?.cancel();
          throw new Error('此产物是二进制文件，请指定保存路径。');
        }
        write(await response.text());
        return;
      }
      default:
        throw new Error('未知命令。运行 help 查看用法。');
    }
  write(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRuntimeCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write((error instanceof Error ? error.message : '操作未完成') + '\n');
    process.exitCode = 1;
  });
}
