import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';

/** 原子更新 QQ 配置，重新录入凭据时沿用已有接收方式。 */
export async function saveQqBotConfig(path: string, appId: string, secret: string, transport?: string) {
  if (!/^[1-9]\d{0,19}$/.test(appId) || !/^\S+$/.test(secret)) throw new Error('请核对 AppID 和 AppSecret 的格式。');
  const quote = ["'", '"'].find(value => !secret.includes(value));
  if (!quote) throw new Error('请在部署环境中直接配置此格式的 AppSecret。');
  let existing = '';
  try { existing = await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const current = parseEnv(existing);
  const mode = transport ?? current.X_AGENT_QQ_BOT_TRANSPORT ?? 'webhook';
  if (mode !== 'webhook' && mode !== 'websocket') throw new Error('QQ 接收方式须为 webhook 或 websocket。');
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const prefix = existing.replace(/^[ \t]*(?:export[ \t]+)?X_AGENT_QQ_(?:TRANSPORT|BOT_TRANSPORT|BOT_APP_ID|BOT_APP_SECRET)[ \t]*=[^\r\n]*(?:\r?\n|$)/gm, '');
  const next = prefix + (prefix && !prefix.endsWith('\n') ? eol : '') +
    ['X_AGENT_QQ_TRANSPORT=official', 'X_AGENT_QQ_BOT_TRANSPORT=' + mode,
      'X_AGENT_QQ_BOT_APP_ID=' + appId, 'X_AGENT_QQ_BOT_APP_SECRET=' + quote + secret + quote, ''].join(eol);
  const expected = { ...current, X_AGENT_QQ_TRANSPORT: 'official', X_AGENT_QQ_BOT_TRANSPORT: mode,
    X_AGENT_QQ_BOT_APP_ID: appId, X_AGENT_QQ_BOT_APP_SECRET: secret };
  const actual = parseEnv(next);
  if (Object.keys(expected).length !== Object.keys(actual).length || Object.entries(expected).some(([name, value]) => actual[name] !== value))
    throw new Error('现有环境文件含多行或特殊格式，无法安全更新。请用部署面板配置。');
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, next, { mode: 0o600, flag: 'wx', flush: true });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
  return mode;
}

async function main() {
  const { values } = parseArgs({ options: { output: { type: 'string', default: '.env.next' }, transport: { type: 'string' } } });
  const path = resolve(values.output!);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互式终端中运行，以便隐藏密钥输入。');
  let hidden = false;
  const output = new Writable({ write(chunk, _encoding, done) {
    if (hidden) done(); else process.stdout.write(chunk, done);
  } });
  const terminal = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const abort = new AbortController();
  terminal.on('SIGINT', () => abort.abort());
  try {
    console.log('将 QQ 官方机器人配置保存到 ' + path);
    const appId = (await terminal.question('AppID：', { signal: abort.signal })).trim();
    process.stdout.write('AppSecret（输入时隐藏）：');
    hidden = true;
    const secret = await terminal.question('', { signal: abort.signal });
    const mode = await saveQqBotConfig(path, appId, secret, values.transport);
    console.log(mode === 'websocket'
      ? '\n已保存。请在 QQ 开放平台选择 WebSocket，重启 Host 后查看网关就绪记录。'
      : '\n已保存。请在 QQ 开放平台配置 HTTPS 回调 /v1/im/qqbot/webhook。');
  } finally { terminal.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  void main().catch(error => {
    console.error(error instanceof Error ? error.message : '配置未保存。');
    process.exitCode = 1;
  });
