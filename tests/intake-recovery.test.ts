import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Application } from '../src/core/application.js';
import type { Decide } from '../src/core/router.js';
import type { WatchRule } from '../src/core/types.js';
import type { HarnessAdapter } from '../src/adapters/harness/types.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/storage/store.js';

interface Fixture {
  directory: string;
  app: Application;
  store: Store;
  releases: Array<() => void>;
}
const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.releases.forEach((release) => release());
    await fixture.app.close();
    fixture.store.close();
    const base = await realpath(tmpdir());
    const target = await realpath(fixture.directory);
    const rel = relative(base, target);
    if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !rel.startsWith('x-agent-intake-test-'))
      throw new Error('Unexpected intake test directory');
    await rm(target, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function setup(decide: Decide) {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-intake-test-'));
  const config = loadConfig({
    X_AGENT_TOKEN: 'intake-owner-token-12345678',
    X_AGENT_DATA_DIR: join(directory, 'state'),
    X_AGENT_READ_ROOT: join(directory, 'inbox'),
    X_AGENT_WRITE_ROOT: join(directory, 'output'),
  });
  const store = new Store(join(config.dataDir, 'business.sqlite'));
  const harness: HarnessAdapter = {
    kind: 'pi',
    capabilities: {},
    start: async () => ({
      sessionRef: 'unused',
      completion: Promise.resolve({ status: 'stopped', text: '', sessionRef: 'unused' }),
      addInput: async () => ({ delivery: 'queued' }),
      stop: async () => {},
      dispose: () => {},
    }),
  };
  const app = new Application(config, store, new Map([['pi', harness]]), decide);
  const fixture = { directory, app, store, releases: [] as Array<() => void> };
  fixtures.push(fixture);
  await app.initialize();
  return { ...fixture, config };
}

describe('intake recovery and observation acknowledgement', () => {
  it('does not acknowledge a failed watch hash, then joins its durable retry and creates one Task', async () => {
    let calls = 0;
    const retryEntered = deferred();
    const releaseRetry = deferred();
    const fixture = await setup(async ({ observation }) => {
      expect(observation).toBe(true);
      calls++;
      if (calls === 1) throw new Error('Transient Router outage');
      retryEntered.resolve();
      await releaseRetry.promise;
      return { action: 'new', goal: 'Prepare observed material', reason: 'Preauthorized work' };
    });
    fixture.releases.push(releaseRetry.resolve);
    const rule = fixture.app.addWatch({ instruction: '收到新资料后准备摘要' });
    await writeFile(join(fixture.config.readRoot, 'incoming.txt'), 'A new document', 'utf8');
    await fixture.app.scanWatches().catch(() => {});
    expect(fixture.app.tasks()).toHaveLength(0);
    expect(fixture.store.get<WatchRule>('watches', rule.id)?.known).toEqual({});
    const failed = fixture.store.list<{
      status: string;
      input: { observation?: boolean };
      attempts?: number;
      nextAttemptAt?: number;
    }>('inbox');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.status).toBe('failed');
    expect(failed[0]?.input.observation).toBe(true);
    expect(failed[0]?.attempts).toBeGreaterThan(0);
    expect(failed[0]?.nextAttemptAt).toBeGreaterThan(Date.now());

    // Advance only the due-time source; real filesystem I/O and Promise ordering remain real.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
    const tick = fixture.app.tick();
    await Promise.race([
      retryEntered.promise,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('Retry did not start')), 1500),
      ),
    ]);
    let scanSettled = false;
    const rescan = fixture.app.scanWatches().then(() => {
      scanSettled = true;
    });
    await new Promise<void>((done) => setTimeout(done, 30));
    expect(scanSettled).toBe(false);
    expect(fixture.store.get<WatchRule>('watches', rule.id)?.known).toEqual({});
    releaseRetry.resolve();
    await Promise.all([tick, rescan]);
    expect(calls).toBe(2);
    expect(fixture.app.tasks()).toHaveLength(1);
    expect(fixture.app.inputs(fixture.app.tasks()[0]!.id)).toHaveLength(1);
    expect(Object.keys(fixture.store.get<WatchRule>('watches', rule.id)!.known)).toHaveLength(1);
    expect(fixture.store.list<{ status: string }>('inbox')[0]?.status).toBe('processed');
  });

  it('lets concurrent same-source callers await one judgment and receive the same durable Task', async () => {
    let calls = 0;
    const entered = deferred();
    const release = deferred();
    const fixture = await setup(async () => {
      calls++;
      entered.resolve();
      await release.promise;
      return { action: 'new', reason: 'Authorized request' };
    });
    fixture.releases.push(release.resolve);
    const input = {
      actorId: 'owner',
      sourceId: 'same-source',
      threadId: 'shared-thread',
      text: 'Prepare a report',
    };
    const first = fixture.app.receive(input);
    await entered.promise;
    let secondSettled = false;
    const second = fixture.app.receive(input).then((result) => {
      secondSettled = true;
      return result;
    });
    await new Promise<void>((done) => setTimeout(done, 25));
    expect(secondSettled).toBe(false);
    release.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a.task?.id).toBeTruthy();
    expect(b.task?.id).toBe(a.task?.id);
    expect(calls).toBe(1);
    expect(fixture.app.inputs(a.task!.id)).toHaveLength(1);
  });
});
