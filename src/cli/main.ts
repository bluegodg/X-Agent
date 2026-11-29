import { randomUUID } from 'node:crypto';

const [command, ...args] = process.argv.slice(2);
const base = (process.env.X_AGENT_URL ?? 'http://127.0.0.1:4310').replace(/\/$/, '');
const token = process.env.X_AGENT_TOKEN;
let route = '/v1/tasks';
let method = 'GET';
let body: unknown;
switch (command) {
  case 'ask':
    route = '/v1/messages';
    method = 'POST';
    body = { text: args.join(' '), sourceId: randomUUID(), threadId: process.env.X_AGENT_THREAD_ID };
    break;
  case 'tasks':
    break;
  case 'task':
    route += `/${encodeURIComponent(args[0] ?? '')}`;
    break;
  case 'input':
    route += `/${encodeURIComponent(args[0] ?? '')}/input`;
    method = 'POST';
    body = { text: args.slice(1).join(' ') };
    break;
  case 'stop':
  case 'resume':
  case 'accept':
    route += `/${encodeURIComponent(args[0] ?? '')}/${command}`;
    method = 'POST';
    body = {};
    break;
  case 'remember':
    route = '/v1/memory';
    method = 'POST';
    body = { key: args[0], text: args.slice(1).join(' ') };
    break;
  case 'recall':
    route = '/v1/memory/recall';
    method = 'POST';
    body = { query: args.join(' ') };
    break;
  case 'forget':
    route = `/v1/memory/${encodeURIComponent(args[0] ?? '')}`;
    method = 'DELETE';
    break;
  case 'memory':
    route = '/v1/memory';
    break;
  case 'watch':
    route = '/v1/watches';
    method = 'POST';
    body = { path: args[0] ?? '.', instruction: args.slice(1).join(' ') };
    break;
  case 'events':
    route = '/v1/events';
    break;
  case 'devices':
    route = '/v1/devices';
    break;
  case 'peers':
    route = '/v1/peers';
    break;
  case 'delegate':
    route += `/${encodeURIComponent(args[0] ?? '')}/delegate`;
    method = 'POST';
    body = { peerId: args[1], goal: args.slice(2).join(' ') };
    break;
  default:
    console.log(
      'Commands: ask <text> | tasks | task <id> | input <id> <text> | stop/resume/accept <id> | remember <key> <text> | recall <query> | forget <key> | memory | watch <relativeDir> <instruction> | events | devices | peers | delegate <task> <peer> <goal>',
    );
    process.exit(0);
}
if (!token) throw new Error('Set X_AGENT_TOKEN before using CLI');
const response = await fetch(`${base}${route}`, {
  method,
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
  redirect: 'error',
});
console.log(JSON.stringify(await response.json(), null, 2));
if (!response.ok) process.exitCode = 1;
