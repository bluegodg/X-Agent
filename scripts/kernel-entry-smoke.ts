import { spawn, type ChildProcess } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(`.x-agent-next/verification/entry-${Date.now()}`);
await mkdir(root, { recursive: true });
const profilesFile = join(root, 'native-first-profiles.json');
await writeFile(
  profilesFile,
  JSON.stringify({ profiles: { default: { managedWork: { jobs: false, subagents: false } } } }),
);
const pkg = JSON.parse(await readFile('package.json', 'utf8')) as { scripts: Record<string, string> };
const token = 'isolated-entry-owner-token';
const workbenchPassword = 'isolated-workbench-password';
const processes: ChildProcess[] = [];
const logs: Array<() => unknown> = [];
function launch(name: string, agentId: string, data: string) {
  const parts = pkg.scripts[name]!.split(' ');
  assert.equal(parts.shift(), 'node');
  const child = spawn(process.execPath, parts, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      X_AGENT_ID: agentId,
      X_AGENT_OWNER_ID: 'entry-owner',
      X_AGENT_TOKEN: token,
      X_AGENT_OWNER_PASSWORD: workbenchPassword,
      X_AGENT_HOST: '127.0.0.1',
      X_AGENT_NEXT_DATA_DIR: join(root, data),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'inbox'),
      X_AGENT_NEXT_ARTIFACT_ROOT: join(root, data, 'artifacts'),
      X_AGENT_PI_PROFILES_FILE: profilesFile,
      X_AGENT_PI_PROFILE: 'default',
      X_AGENT_PI_AGENT_DIR: join(root, data, 'pi-agent'),
      X_AGENT_PI_WORKSPACE_DIR: join(root, data, 'workspace'),
      X_AGENT_WORKER_HARNESS: 'pi',
      X_AGENT_DSH_ENABLED: 'false',
      X_AGENT_NEXT_PORT: '0',
      // Keep a nonempty test endpoint: Node --env-file would refill an undefined value.
      X_AGENT_MEMORY_URL: 'http://127.0.0.1:9',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  processes.push(child);
  let text = '';
  child.stdout?.on('data', (d) => (text += String(d)));
  child.stderr?.on('data', (d) => (text += String(d)));
  logs.push(() => ({ name, data, exitCode: child.exitCode, text: text.replaceAll(token, '<redacted>') }));
  return { child, logs: () => text };
}
async function until<T>(work: () => T | undefined, ms = 30000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = work();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error('Entrypoint did not reach expected state');
}
const evidence: Record<string, unknown> = { checks: [] };
try {
  for (const name of ['dev', 'start']) {
    const current = launch(name, `entry-${name}`, name);
    const url = await until(() => {
      if (current.child.exitCode !== null) throw Error(current.logs());
      return current.logs().match(/listening at (http:\/\/[^\s]+)/)?.[1];
    });
    const homepage = await until(() => current.logs().match(/工作台首页[^\n]+?(http:\/\/[^\s]+)/)?.[1]);
    assert.equal(homepage, new URL('/', url).href);
    const login = await fetch(new URL('/v1/owner/login', homepage), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ password: workbenchPassword }),
    });
    assert.equal(login.status, 200);
    assert(login.headers.getSetCookie().some((cookie) => cookie.toLowerCase().includes('httponly')));
    const health = (await (await fetch(`${url}/health`)).json()) as any;
    assert.equal(health.kernel, 'v0.2.1');
    // A descriptive health label is not an architecture acceptance result. Exercise
    // ownership below and leave capability verification to its own benchmark cases.
    assert.equal(typeof health.conformance, 'string');
    assert(health.conformance.startsWith('local-v0.2.1-'));
    const duplicate = launch(name, `entry-${name}`, `${name}-second-db`);
    await until(() => (duplicate.child.exitCode === null ? undefined : duplicate.child.exitCode));
    assert(duplicate.child.exitCode !== 0);
    assert(duplicate.logs().includes('already owns'));
    assert((await fetch(`${url}/health`)).ok);
    assert(!current.logs().includes(token));
    assert(!current.logs().includes(workbenchPassword));
    (evidence.checks as unknown[]).push({
      entry: name,
      workbenchOpensAtRoot: true,
      workbenchPasswordAccepted: true,
      newKernel: health.kernel,
      declaredConformance: health.conformance,
      uniqueIdentityAcrossDatabases: true,
    });
    current.child.kill();
  }
  const legacy = spawn(process.execPath, ['--import', 'tsx', 'src/host/main.ts'], {
    env: { ...process.env, X_AGENT_LEGACY_SANDBOX: undefined, X_AGENT_TOKEN: token },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  processes.push(legacy);
  let log = '';
  legacy.stderr.on('data', (d) => (log += String(d)));
  await until(() => (legacy.exitCode === null ? undefined : legacy.exitCode));
  assert(legacy.exitCode !== 0 && log.includes('Legacy runtime is read-only reference'));
  evidence.legacyDirectEntryRejected = true;
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = String(error);
  evidence.logs = logs.map((read) => read());
  process.exitCode = 1;
} finally {
  for (const process of processes) if (process.exitCode === null) process.kill();
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ root, ...evidence }, null, 2));
}
