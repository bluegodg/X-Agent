import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostModelSettings } from '../../src/runtime/model-settings.js';
import { WorkerDiscovery } from '../../src/runtime/worker-catalog.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type { RuntimeApi } from '../../src/runtime/api-contract.js';
import { DshHarness } from '../../src/adapters/harness/dsh.js';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import { PiPersistentCoordinatorDriver } from '../../src/runtime/adapters/persistent-coordinator-model.js';
import { answerDshModel, createDshProviderFixture } from '../helpers/dsh-provider-fixture.js';

const deepseek = { provider: 'deepseek', model: 'deepseek-flash' };
const anthropic = { provider: 'anthropic', model: 'claude-haiku-4-5' };
const roots: string[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'x-model-settings-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
});

it('isolates Router and per-device Agent keys across HTTP, edits and Host restarts', async () => {
  const root = await directory();
  const settings = new HostModelSettings(deepseek, root);
  const app = createRuntimeHttp(
    {
      hostModels: settings,
      authenticateNode: (id: string, token: string) => token === 'node-' + id,
    } as unknown as RuntimeApi,
    'isolated-owner-password',
  );
  const owner = { authorization: 'Bearer isolated-owner-password' };
  const node = (id: string) => ({ authorization: 'Bearer node-' + id, 'x-agent-model-key': 'accept' });
  const update = (url: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url, headers: owner, payload });
  const desktop = '/v1/owner/devices/desktop/models/';
  const keys = [
    'model-test-router',
    'model-test-desktop-pi',
    'model-test-desktop-dsh',
    'model-test-laptop-pi',
  ];
  try {
    expect((await app.inject('/v1/owner/models')).statusCode).toBe(401);
    expect((await update('/v1/owner/models', { selection: anthropic, apiKey: keys[0] })).statusCode).toBe(
      200,
    );
    expect(
      (await app.inject({ url: '/v1/nodes/desktop/model-settings/pi', headers: node('desktop') })).json(),
    ).toEqual({ model: null });
    expect((await update(desktop + 'pi', { selection: anthropic, apiKey: keys[1] })).statusCode).toBe(200);
    await update(desktop + 'dsh', { selection: deepseek, apiKey: keys[2] });
    await update('/v1/owner/devices/laptop/models/pi', { selection: anthropic, apiKey: keys[3] });
    const publicView = await app.inject({ url: '/v1/owner/models', headers: owner });
    expect(publicView.json().router).toEqual({ ...anthropic, savedKey: true });
    for (const key of keys) expect(publicView.body.includes(key)).toBe(false);
    expect(
      (await app.inject({ url: '/v1/nodes/desktop/model-settings/pi', headers: node('laptop') })).statusCode,
    ).toBe(401);
    expect((await app.inject({ url: '/v1/owner/models', headers: node('desktop') })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          url: '/v1/nodes/desktop/model-settings/pi',
          headers: { authorization: 'Bearer node-desktop' },
        })
      ).statusCode,
    ).toBe(400);
    const restored = new HostModelSettings(deepseek, root);
    expect(restored.router().apiKey).toBe(keys[0]);
    expect(restored.worker({ nodeId: 'desktop', harness: 'pi' })?.apiKey).toBe(keys[1]);
    expect(restored.worker({ nodeId: 'desktop', harness: 'dsh' })?.apiKey).toBe(keys[2]);
    expect(restored.worker({ nodeId: 'laptop', harness: 'pi' })?.apiKey).toBe(keys[3]);
    expect(
      (await update(desktop + 'pi', { selection: { provider: 'deepseek', model: anthropic.model } }))
        .statusCode,
    ).toBe(400);
    await update(desktop + 'pi', { selection: anthropic });
    expect(settings.worker({ nodeId: 'desktop', harness: 'pi' })?.apiKey).toBe(keys[1]);
    await update(desktop + 'pi', { selection: deepseek });
    expect(settings.worker({ nodeId: 'desktop', harness: 'pi' })).toEqual(deepseek);
    await update(desktop + 'dsh', { selection: null });
    expect(settings.worker({ nodeId: 'desktop', harness: 'dsh' })).toBeUndefined();
    await update('/v1/owner/models', { selection: anthropic, clearKey: true });
    expect(settings.router()).toEqual(anthropic);
  } finally {
    await app.close();
  }
});

it('discovers a device-authenticated Pi provider even when the device has no preferred model', async () => {
  const root = await directory();
  const native = join(root, 'device-pi');
  await mkdir(native);
  vi.stubEnv('PI_CODING_AGENT_DIR', native);
  // Put the credential only in Pi's native account. Discovery must not request a model response.
  await writeFile(join(native, 'auth.json'), JSON.stringify({ anthropic: { type: 'api_key', key: 'device-only-test' } }));
  const rows = await new WorkerDiscovery({
    enabled: ['pi'], dataDir: root, piAgentDir: join(root, 'pi-agent'),
  }).refresh();
  const pi = rows.find(row => row.harness === 'pi');
  expect(pi?.modelsStatus).toBe('available');
  expect(pi?.models.map(entry => entry.id)).toContain(anthropic.model);
});

it('switches provider and credential at the next Router turn in the same native Session', async () => {
  const root = await directory();
  const settings = new HostModelSettings(deepseek, root);
  const wire: Array<{ model: string; matched: boolean }> = [];
  const provider = await createDshProviderFixture((request, response, incoming) => {
    const first = request.body.model === deepseek.model;
    wire.push({
      model: request.body.model,
      matched: first
        ? incoming.headers.authorization === 'Bearer fixture-router-first'
        : incoming.headers['x-api-key'] === 'fixture-router-second',
    });
    answerDshModel(request, response, first ? 'FIRST_ROUTE' : 'SECOND_ROUTE');
  });
  const driver = new PiPersistentCoordinatorDriver(
    { dataDir: root, readRoot: root, ...deepseek },
    undefined,
    {
      resolveModel: () => settings.router(),
      harnessFactory: (config) => new PiHarness({ ...config, baseURL: provider.baseURL }),
    },
  );
  try {
    const turn = { sessionId: 'owner-main', systemPrompt: 'Answer briefly.', tools: [], onSession: () => {} };
    settings.save({ selection: deepseek, apiKey: 'fixture-router-first' });
    const first = await driver.run({ ...turn, turnId: 'first', prompt: 'Hello' });
    settings.save({ selection: anthropic, apiKey: 'fixture-router-second' });
    const second = await driver.run({
      ...turn,
      turnId: 'second',
      sessionRef: first.sessionRef,
      prompt: 'Hello again',
    });
    expect(second).toMatchObject({ sessionRef: first.sessionRef, text: 'SECOND_ROUTE' });
    expect(wire).toEqual([
      { model: deepseek.model, matched: true },
      { model: anthropic.model, matched: true },
    ]);
  } finally {
    await driver.close();
    await provider.close();
  }
}, 40_000);

it.each(['native-pi', 'native-dsh', 'assigned-dsh'] as const)(
  'sends the selected Anthropic model and the correct credential using %s',
  async (harness) => {
    const root = await directory();
    const cwd = join(root, 'workspace');
    await mkdir(cwd);
    const expectedKey = 'fixture-device-only-key';
    let matchedHeader = false;
    const provider = await createDshProviderFixture((request, response, incoming) => {
      matchedHeader = incoming.headers['x-api-key'] === expectedKey;
      answerDshModel(request, response, 'MODEL_ROUTE_CONFIRMED');
    });
    const native = join(root, 'native');
    await mkdir(native);
    vi.stubEnv('DSH_HOME', native);
    vi.stubEnv('PI_CODING_AGENT_DIR', native);
    let handle;
    try {
      if (harness === 'native-pi') {
        await writeFile(
          join(native, 'settings.json'),
          JSON.stringify({ defaultProvider: anthropic.provider, defaultModel: anthropic.model }),
        );
        await writeFile(
          join(native, 'auth.json'),
          JSON.stringify({ anthropic: { type: 'api_key', key: expectedKey } }),
        );
        await writeFile(
          join(native, 'models.json'),
          JSON.stringify({ providers: { anthropic: { baseUrl: provider.baseURL } } }),
        );
      }
      const patchFile = join(native, 'test-profile.json');
      if (harness === 'native-dsh') {
        await writeFile(
          join(native, '.credentials.yaml'),
          'version: 1\nrefs:\n  TEST_DSH_PROVIDER: ' + expectedKey + '\n',
          { mode: 0o600 },
        );
        await writeFile(
          patchFile,
          JSON.stringify([
            { id: 'agent-default-model', config: anthropic },
            {
              id: 'llm-pi-ai',
              config: {
                providers: { anthropic: { apiKeyEnv: 'TEST_DSH_PROVIDER', baseURL: provider.baseURL } },
              },
            },
          ]),
        );
      }
      const adapter =
        harness === 'native-pi'
          ? new PiHarness({ dataDir: root })
          : harness === 'native-dsh'
            ? new DshHarness({ dataDir: root, profile: { patchPaths: [patchFile] } })
            : new DshHarness({ dataDir: root, ...anthropic, baseURL: provider.baseURL, apiKey: expectedKey });
      handle = await adapter.start({ taskId: 'demo', assignmentId: 'first', prompt: 'Confirm', cwd });
      const result = await handle.completion;
      expect(result, result.error).toMatchObject({ status: 'completed', text: 'MODEL_ROUTE_CONFIRMED' });
      expect(provider.requests.at(-1)?.body.model).toBe(anthropic.model);
      expect(provider.requests.at(-1)?.path).toMatch(/\/messages/);
      expect(matchedHeader).toBe(true);
      if (harness === 'assigned-dsh')
        expect(
          (await readFile(join(native, '.credentials.yaml'), 'utf8').catch(() => '')).includes(expectedKey),
        ).toBe(false);
    } finally {
      await handle?.dispose?.();
      await provider.close();
    }
  },
  55_000,
);
