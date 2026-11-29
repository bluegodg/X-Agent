import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PiPersistentCoordinatorDriver } from '../src/runtime/adapters/persistent-coordinator-model.js';
import { verifyCoordinatorRuntime } from './kernel-coordinator-runtime-phase.js';

// Fresh native coordinator state only. Never opens the personal Host or messaging channels.
if (!process.env.DEEPSEEK_API_KEY) throw Error('Set the existing local DEEPSEEK_API_KEY');
const started = Date.now();
const driverOnly = process.argv.includes('--driver-only');
const runtimeOnly = process.argv.includes('--runtime-only');
if (driverOnly && runtimeOnly) throw new Error('Choose either --driver-only or --runtime-only');
const root = resolve('.x-agent-next/verification', `coordinator-real-${started}`);
await mkdir(root, { recursive: true });
const evidencePath = join(root, 'evidence.json');
const evidence = {
  startedAt: new Date(started).toISOString(),
  ok: false,
  isolated: true,
  realCoordinatorModel: true,
  personalHostTouched: false,
  externalPlatformMessages: false,
  scope: driverOnly
    ? 'Direct native coordinator Session continuity only.'
    : runtimeOnly
      ? 'Two isolated runtime processes, report coordination, cancellation protection and scoped Sessions.'
      : 'Real native continuity plus two isolated runtime processes, report coordination and cancellation protection.',
  cases: [] as Record<string, unknown>[],
  error: undefined as string | undefined,
  finishedAt: undefined as string | undefined,
};
const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2));
let activeDriver: PiPersistentCoordinatorDriver | undefined;
const watchdog = setTimeout(() => {
  evidence.error = 'Coordinator verification exceeded 600 seconds';
  void save().finally(() => process.exit(1));
}, 600_000);
watchdog.unref();

try {
  if (!runtimeOnly) {
    const base = join(root, 'native-driver');
    await mkdir(base, { recursive: true });
    const config = {
      dataDir: join(base, 'state'),
      readRoot: join(base, 'input'),
      provider: process.env.X_AGENT_PROVIDER ?? 'deepseek',
      model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    };
    await mkdir(config.dataDir, { recursive: true });
    await mkdir(config.readRoot, { recursive: true });
    const systemPrompt =
      'You are an isolated coordinator persistence test. Preserve the context of this native Session. Do not use tools, files or external actions. Follow the current test message and answer briefly.';
    const sessionId = `main-${randomUUID()}`;
    const marker = `COORDINATOR_CONTEXT_${randomUUID()}`;
    let persistedRef: string | undefined;
    const onSession = async (ref: string) => {
      if (persistedRef) assert.equal(ref, persistedRef, 'A resumed native Session must retain its reference');
      persistedRef = ref;
      await writeFile(join(base, 'session-reference.json'), JSON.stringify({ sessionId, sessionRef: ref }));
    };
    const firstDriver = new PiPersistentCoordinatorDriver(config);
    activeDriver = firstDriver;
    const first = await firstDriver.run({
      sessionId,
      turnId: randomUUID(),
      systemPrompt,
      prompt: {
        kind: 'seed',
        marker,
        instruction: 'Retain this marker in our conversation context. Reply with ACK only.',
      },
      tools: [],
      onSession,
    });
    assert(persistedRef, 'The native reference must be persisted before model completion');
    assert.equal(first.sessionRef, persistedRef);
    const firstRef = persistedRef;
    const firstNative = await readFile(firstRef, 'utf8');
    assert(firstNative.includes(marker), 'The first message must exist in the actual native transcript');
    await firstDriver.close();
    activeDriver = undefined;

    // Reconstructing the driver models a process-local object restart. The second prompt deliberately omits marker.
    const secondDriver = new PiPersistentCoordinatorDriver(config);
    activeDriver = secondDriver;
    const secondPrompt = {
      kind: 'recall-after-driver-restart',
      instruction:
        'What exact marker did I give you in the earlier seed message of this same Session? Reply with that exact marker only. Do not invent a new one.',
    };
    assert(!JSON.stringify(secondPrompt).includes(marker));
    const second = await secondDriver.run({
      sessionId,
      turnId: randomUUID(),
      sessionRef: firstRef,
      systemPrompt,
      prompt: secondPrompt,
      tools: [],
      onSession,
    });
    assert.equal(second.sessionRef, firstRef);
    assert(
      second.text.includes(marker),
      'The real model must recover the marker from resumed native context',
    );
    const secondNative = await readFile(firstRef, 'utf8');
    assert(secondNative.includes('recall-after-driver-restart'));
    assert(secondNative.length > firstNative.length);
    const result = {
      scenario: 'native_context_continuity_after_driver_reconstruction',
      ok: true,
      sessionId,
      sessionRef: firstRef,
      marker,
      firstText: first.text,
      secondText: second.text,
      firstBytes: Buffer.byteLength(firstNative),
      secondBytes: Buffer.byteLength(secondNative),
      secondPromptOmittedMarker: true,
      driverReconstructed: true,
      hostProcessRestartTested: false,
    };
    evidence.cases.push(result);
    await save();
    await secondDriver.close();
    activeDriver = undefined;
    console.log(JSON.stringify({ scenario: result.scenario, ok: true, evidence: evidencePath }));
  }
  if (!driverOnly) {
    const integration = await verifyCoordinatorRuntime(root);
    evidence.cases.push(integration);
    await save();
  }
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await activeDriver?.close();
  clearTimeout(watchdog);
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, evidence: evidencePath, error: evidence.error }));
}
