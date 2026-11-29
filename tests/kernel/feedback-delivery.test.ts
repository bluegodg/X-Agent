import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { verifyFeedbackDelivery } from '../../scripts/kernel-feedback-smoke.js';

describe('actual local HTTP feedback and owner delivery', () => {
  it('delivers private notices, joins incident recovery, recovers closed channels without recursion, and returns the owner result to the verified entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'x-agent-feedback-http-'));
    let passed = false;
    try {
      const result = await verifyFeedbackDelivery(directory);
      expect(result).toMatchObject({
        ok: true,
        isolated: true,
        realLoopbackHttp: true,
        realModel: false,
        externalPlatformMessages: false,
      });
      expect((result.cases as Array<{ ok: boolean }>).every((value) => value.ok)).toBe(true);
      expect(result.cases).toHaveLength(12);
      expect(result.cases).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'rejected_execution_fact_explained_over_authenticated_http_once',
            ok: true,
          }),
          expect.objectContaining({ name: 'answered_business_question_is_not_later_published', ok: true }),
        ]),
      );
      passed = true;
    } catch (error) {
      throw new Error(
        `Loopback verification failed; evidence retained at ${join(directory, 'evidence.json')}`,
        { cause: error },
      );
    } finally {
      if (passed) {
        const target = resolve(directory),
          rel = relative(resolve(tmpdir()), target);
        if (isAbsolute(rel) || rel.startsWith('..') || !basename(target).startsWith('x-agent-feedback-http-'))
          throw new Error('Unexpected loopback fixture cleanup target');
        await rm(target, { recursive: true, force: true });
      }
    }
  }, 25000);
});
