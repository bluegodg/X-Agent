import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { ArtifactStore } from '../../src/runtime/adapters/artifacts.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { clientCore } from '../../src/runtime/web/client-core.js';

it('keeps attachment bytes intact in the CLI and workbench and prints only text artifacts to the terminal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-download-'));
  const config = runtimeConfig({
    X_AGENT_ID: 'download-check',
    X_AGENT_TOKEN: 'isolated-owner-download-token',
    X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'input'),
  });
  const runtime = await createRuntime(config);
  const server = createRuntimeHttp(runtime.api, config.token);
  const database = new KernelDatabase(join(config.dataDir, 'kernel.sqlite'));
  try {
    const store = new ArtifactStore(config.artifactRoot, database.repository('artifacts'), {
      next: randomUUID,
    });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xd, 0xa, 0x1a, 0xa, 0xff, 0, 0xc3, 0x28]);
    const binary = await store.putBytes('task', 'assignment', '作品.png', bytes, 'image/png');
    const text = await store.put('task', 'assignment', '文字.txt', '中文欢迎词');
    const url = await server.listen({ port: 0, host: '127.0.0.1' });
    const cli = (...args: string[]) =>
      promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/runtime/cli.ts', 'artifact', ...args], {
        env: { ...process.env, X_AGENT_TOKEN: config.token, X_AGENT_URL: url },
      });
    const destination = join(root, '下载.png');
    expect((await cli(binary.id, destination)).stdout).toContain(destination);
    expect(await readFile(destination)).toEqual(bytes);
    await expect(cli(binary.id)).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining('请指定保存路径'),
    });
    expect((await cli(text.id)).stdout.trim()).toBe('中文欢迎词');

    let downloadBlob: Blob | undefined;
    let clicked = false;
    const anchor = {
      href: '',
      download: '',
      click: () => {
        clicked = true;
      },
      remove: () => {},
    };
    const login = await fetch(new URL('/v1/owner/login', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ password: config.token }),
    });
    expect(login.status).toBe(200);
    const sessionCookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
    const render = runInNewContext(clientCore + '\ndownloadArtifact', {
      fetch: (path: string, init: RequestInit) => {
        expect(init.credentials).toBe('same-origin');
        const headers = new Headers(init.headers);
        headers.set('cookie', sessionCookie);
        return fetch(new URL(path, url), { ...init, headers });
      },
      URL: {
        createObjectURL: (blob: Blob) => {
          downloadBlob = blob;
          return 'blob:verified-artifact';
        },
      },
      setTimeout: () => {},
      document: { createElement: () => anchor, body: { append: () => {} } },
    }) as (artifact: { id: string; name: string }) => Promise<void>;
    await render(binary);
    expect(clicked).toBe(true);
    expect(anchor.download).toBe(binary.name);
    expect(downloadBlob?.type).toBe('image/png');
    expect(Buffer.from(await downloadBlob!.arrayBuffer())).toEqual(bytes);
  } finally {
    database.close();
    await server.close();
    await runtime.api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
