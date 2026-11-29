import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PiHarness } from '../src/adapters/harness/pi.js';
import { DshHarness } from '../src/adapters/harness/dsh.js';
import type {
  HarnessAdapter,
  NativeInputReceipt,
  WorkerEvent,
  WorkerHandle,
  WorkerInput,
} from '../src/adapters/harness/types.js';
import type { InputDeliveryFact, InputDeliveryIntent } from '../src/kernel/shared/input-delivery.js';
import { verifyInputDeliveryRuntime } from './kernel-input-delivery-runtime.js';

// Real models and native runtimes in fresh private directories. No personal Host or platform messages.
const requested = process.argv[2] ?? 'all';
if (!['pi', 'dsh', 'all'].includes(requested)) throw new Error('Use pi, dsh, or all');
const runtimeOnly = process.argv.includes('--runtime-only');
const includeRuntime = runtimeOnly || process.argv.includes('--runtime');
if (!process.env.DEEPSEEK_API_KEY) throw new Error('Set the existing local DEEPSEEK_API_KEY');
const harnesses = runtimeOnly
  ? []
  : requested === 'all'
    ? (['pi', 'dsh'] as const)
    : [requested as 'pi' | 'dsh'];
const started = Date.now();
const root = resolve('.x-agent-next/verification', `input-delivery-real-${started}`);
await mkdir(root, { recursive: true });
const evidencePath = join(root, 'evidence.json');
const evidence = {
  startedAt: new Date(started).toISOString(),
  ok: false,
  isolated: true,
  realModel: true,
  realNativeHarnesses: true,
  personalHostTouched: false,
  externalPlatformMessages: false,
  scope: includeRuntime
    ? 'Native delivery plus real Pi runtime R choice, live reference delivery and F/T responsibility.'
    : 'Native delivery scheduling and receipts. Business F/T ownership is a separate runtime assertion.',
  cases: [] as Record<string, unknown>[],
  finishedAt: undefined as string | undefined,
  error: undefined as string | undefined,
};
const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function until<T>(label: string, read: () => T | undefined, timeout = 100_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}
type DeliveryReceipt = NativeInputReceipt & { delivery?: InputDeliveryFact };
let active: WorkerHandle | undefined;
const watchdog = setTimeout(() => {
  evidence.error = 'Real input delivery verification exceeded 600 seconds';
  void save().finally(() => process.exit(1));
}, 600_000);
watchdog.unref();

try {
  for (const name of harnesses) {
    const base = join(root, name);
    const workspace = join(base, 'workspace');
    await mkdir(workspace, { recursive: true });
    const model = {
      provider: process.env.X_AGENT_PROVIDER ?? 'deepseek',
      model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
      maxTokens: 1800,
    };
    const harness: HarnessAdapter =
      name === 'pi'
        ? new PiHarness({
            ...model,
            mode: 'agent',
            dataDir: join(base, 'state'),
            profile: { agentDir: join(base, 'pi-agent'), workspaceDir: workspace, mcp: false },
          })
        : new DshHarness({
            ...model,
            dataDir: join(base, 'state'),
            profile: {
              id: 'delivery-proof',
              revision: 'delivery-proof-1',
              workspaceDir: workspace,
              dshHome: join(base, 'dsh-home'),
              profile: 'sdk',
              permissionPreset: 'danger-full-access',
              initializeTimeoutMs: 60_000,
            },
          });
    const entered = deferred<void>();
    const release = deferred<void>();
    const finishIdle = deferred<boolean>();
    const nativeRequests: Array<{ at: string }> = [];
    const nativeEvents: WorkerEvent[] = [];
    const receipts: DeliveryReceipt[] = [];
    const idleEntries: Array<{ at: string; aborted: boolean }> = [];
    const timeline: Array<{ event: string; at: string; inputId?: string; stage?: string }> = [];
    const trace = (event: string) => timeline.push({ event, at: new Date().toISOString() });
    let drainFinal = false;
    let released = false;
    const result: Record<string, unknown> = {
      harness: name,
      ok: false,
      runtimeBusinessOwnershipVerified: false,
    };
    evidence.cases.push(result);
    const marker = (kind: string) => `${kind}_${name.toUpperCase()}_${randomUUID()}`;
    const followupMarker = marker('FOLLOWUP');
    const steerMarker = marker('STEER');
    const hotReferenceMarker = marker('HOT_REFERENCE');
    const passiveMarker = marker('PASSIVE_REFERENCE');
    const wakeMarker = marker('WAKE_REFERENCE');
    const input = (
      id: string,
      text: string,
      role: 'work' | 'reference',
      timing: InputDeliveryIntent['timing'],
      wake: boolean,
    ): WorkerInput & { deliveryIntent: InputDeliveryIntent } => ({
      id,
      text,
      role,
      routeRevision: 1,
      deliveryIntent: { timing, wake, reason: 'Controlled native delivery verification', source: 'system' },
    });
    try {
      active = await harness.start({
        taskId: `delivery-task-${randomUUID()}`,
        assignmentId: `delivery-run-${randomUUID()}`,
        cwd: workspace,
        systemPrompt:
          'This is an isolated native input scheduling check. Use only busy_gate when instructed; never use files, shell, web, jobs, or external actions. Reference messages are supporting facts, not new work. Steer instructions update the current reply; follow-up requests are a later reply. Keep each natural reply short. Do not claim to have read an input that has not reached you.',
        prompt:
          'First call the busy_gate tool and wait for its result. After it returns, complete the current reply briefly, respecting any steer input received meanwhile. Then handle separately queued follow-up requests. Never call busy_gate a second time.',
        initialInputs: [
          { id: 'initial-work', role: 'work', text: 'Perform this single controlled delivery check.' },
        ],
        tools: [
          {
            name: 'busy_gate',
            description: 'Enter the verification gate and await release. Call exactly once before answering.',
            schema: { type: 'object', properties: {}, additionalProperties: false },
            execute: async () => {
              trace('busy_gate_entered');
              entered.resolve();
              await release.promise;
              trace('busy_gate_returned');
              return 'Gate released. Continue your current reply using current steer/context, then handle the later follow-up separately.';
            },
          },
        ],
        beforeModelRequest: async () => {
          nativeRequests.push({ at: new Date().toISOString() });
        },
        beforeToolCall: async (call) => {
          if (call.toolName !== 'mcp__x_agent__busy_gate')
            throw new Error(`This verification permits only mcp__x_agent__busy_gate; received ${call.toolName}`);
        },
        onEvent: (event) => {
          nativeEvents.push(event);
        },
        onInputReceipt: (receipt) => {
          const fact = receipt as DeliveryReceipt;
          receipts.push(structuredClone(fact));
          timeline.push({
            event: 'input_receipt',
            at: new Date().toISOString(),
            inputId: receipt.inputId,
            stage: receipt.stage,
          });
        },
        whenIdle: async (signal) => {
          if (drainFinal) return false;
          const entry = { at: new Date().toISOString(), aborted: false };
          idleEntries.push(entry);
          trace('native_idle_window');
          if (signal.aborted) {
            entry.aborted = true;
            return false;
          }
          return Promise.race([
            finishIdle.promise,
            new Promise<boolean>((done) =>
              signal.addEventListener(
                'abort',
                () => {
                  entry.aborted = true;
                  done(false);
                },
                { once: true },
              ),
            ),
          ]);
        },
      });
      const handle = active;
      assert(handle.deliverInput);
      const receipt = (id: string, stage: NativeInputReceipt['stage']) =>
        receipts.find((entry) => entry.inputId === id && entry.stage === stage);
      await until('real model to enter the busy native tool', () =>
        released
          ? undefined
          : timeline.some((entry) => entry.event === 'busy_gate_entered')
            ? true
            : undefined,
      );
      await entered.promise;
      trace('enqueue_followup_first');
      await handle.deliverInput(
        input(
          'queued-followup',
          `This is a separate later request: after finishing the current reply, reply exactly ${followupMarker}.`,
          'work',
          'followup',
          true,
        ),
      );
      trace('enqueue_hot_reference');
      await handle.deliverInput(
        input(
          'hot-reference',
          `Supporting context only: the current check reference is ${hotReferenceMarker}.`,
          'reference',
          'steer',
          false,
        ),
      );
      trace('enqueue_steer_second');
      await handle.deliverInput(
        input(
          'current-steer',
          `Update the current reply after busy_gate: include ${steerMarker} and the current reference, without answering the later request in the same reply.`,
          'work',
          'steer',
          false,
        ),
      );
      assert(!receipt('queued-followup', 'read'), 'Follow-up must wait while the current tool is still held');
      released = true;
      trace('release_busy_gate');
      release.resolve();
      const steerCovered = await until('steer covered by the current native reply', () =>
        receipt('current-steer', 'covered'),
      );
      const referenceCovered = await until('hot reference covered by a real native reply', () =>
        receipt('hot-reference', 'covered'),
      );
      const followupRead = await until('follow-up read after the current reply', () =>
        receipt('queued-followup', 'read'),
      );
      const followupCovered = await until('follow-up covered by its later native reply', () =>
        receipt('queued-followup', 'covered'),
      );
      const steerCoverIndex = timeline.findIndex(
        (entry) => entry.inputId === 'current-steer' && entry.stage === 'covered',
      );
      const followupReadIndex = timeline.findIndex(
        (entry) => entry.inputId === 'queued-followup' && entry.stage === 'read',
      );
      assert(
        steerCoverIndex >= 0 && followupReadIndex > steerCoverIndex,
        'A queued follow-up must not enter the model before the current steered reply finishes',
      );
      assert.equal(receipt('current-steer', 'read')?.delivery?.requestedTiming, 'steer');
      assert.equal(receipt('queued-followup', 'read')?.delivery?.requestedTiming, 'followup');
      assert.equal(receipt('hot-reference', 'read')?.delivery?.requestedTiming, 'steer');
      await until('native idle acceptance window', () => (idleEntries.length ? true : undefined));
      const idle = idleEntries.at(-1)!;
      const beforePassive = nativeRequests.length;
      trace('deliver_passive_while_idle');
      await handle.deliverInput(
        input(
          'idle-passive',
          `Reference only: ${passiveMarker}. Do not start a new reply for this fact alone.`,
          'reference',
          'passive',
          false,
        ),
      );
      await new Promise((done) => setTimeout(done, 800));
      assert.equal(
        nativeRequests.length,
        beforePassive,
        'Passive reference must not cause a provider/model request',
      );
      assert(!idle.aborted, 'Passive reference must not release the held idle window');
      const beforeWake = nativeRequests.length;
      trace('deliver_explicit_idle_wake');
      await handle.deliverInput(
        input(
          'idle-wake',
          `Reference update explicitly wakes this Session: ${wakeMarker}. Briefly acknowledge this update and include that exact marker.`,
          'reference',
          'followup',
          true,
        ),
      );
      await until('explicit idle wake starts a native model request', () =>
        nativeRequests.length > beforeWake ? true : undefined,
      );
      const wakeCovered = await until('explicitly waking reference actually reaches a native reply', () =>
        receipt('idle-wake', 'covered'),
      );
      drainFinal = true;
      finishIdle.resolve(true);
      const report = await handle.completion;
      assert.equal(report.status, 'completed', report.error);
      assert(
        report.text.includes(wakeMarker),
        'The real model must acknowledge the explicit idle wake input',
      );
      Object.assign(result, {
        ok: true,
        sessionRef: handle.sessionRef,
        markers: { followupMarker, steerMarker, hotReferenceMarker, passiveMarker, wakeMarker },
        busyToolActuallyCalled: true,
        followupEnqueuedBeforeSteer: true,
        steerCoveredBeforeFollowupRead: true,
        steerCovered,
        referenceCovered,
        followupRead,
        followupCovered,
        passiveObservationMs: 800,
        passiveDidNotWake: true,
        nativeRequestsBeforePassive: beforePassive,
        nativeRequestsBeforeWake: beforeWake,
        nativeRequestsAfterWake: nativeRequests.length,
        wakeCovered,
        report,
        receipts,
        nativeRequests,
        nativeEvents,
        idleEntries,
        timeline,
      });
      await handle.dispose();
      active = undefined;
      await save();
      console.log(JSON.stringify({ harness: name, ok: true, evidence: evidencePath }));
    } catch (error) {
      Object.assign(result, {
        receipts,
        nativeRequests,
        nativeEvents,
        idleEntries,
        timeline,
        error: error instanceof Error ? error.stack : String(error),
      });
      throw error;
    } finally {
      released = true;
      release.resolve();
      drainFinal = true;
      finishIdle.resolve(false);
      await active?.stop().catch(() => {});
      await active?.dispose();
      active = undefined;
    }
  }
  if (includeRuntime) {
    evidence.cases.push(await verifyInputDeliveryRuntime(root));
    await save();
  }
  evidence.ok = evidence.cases.every((scenario) => scenario.ok === true);
  if (!evidence.ok) process.exitCode = 1;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, evidence: evidencePath, error: evidence.error }));
}
