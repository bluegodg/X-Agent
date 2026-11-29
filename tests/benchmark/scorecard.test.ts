import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  caseCatalog,
  countAxes,
  makeScorecard,
  validateCatalog,
  type ScoreInput,
} from '../../scripts/benchmark/scorecard.js';
import { legacyCases, promotedCases } from '../../scripts/benchmark/legacy-cases.js';

const temporary: string[] = [];
afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'benchmark-score-'));
  temporary.push(dir);
  const cases = caseCatalog
    .filter((row) => row.suiteId === 'state-contracts')
    .map((row) => ({
      id: row.id,
      outcome: 'passed',
      contract: 'passed',
      coverage: 'covered',
      reason: 'verified by fixture',
      checks: [
        { axis: 'outcome', passed: true },
        { axis: 'contract', passed: true },
      ],
    }));
  const path = join(dir, 'evidence.json');
  const bytes = JSON.stringify({ ok: true, cases });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(path, bytes);
  const manifest: ScoreInput = {
    version: '1.4.0',
    selection: ['state-contracts'],
    sourceStable: true,
    verifiersStable: true,
    startedAt: '2026-11-22T00:00:00Z',
    results: [{ id: 'state-contracts', status: 'passed', evidence: [{ path, sha256 }] }],
  };
  return { dir, path, manifest, cases };
}

it('keeps the historical population, promoted scenario and new contract suites distinct', () => {
  expect(legacyCases).toHaveLength(65);
  expect(promotedCases).toHaveLength(1);
  expect(caseCatalog.length).toBeGreaterThan(66);
  const suites = [...new Set(caseCatalog.map((row) => row.suiteId))];
  expect(() => validateCatalog(suites)).not.toThrow();
  expect(() => validateCatalog(suites, [...caseCatalog, caseCatalog[0]!])).toThrow();
});

it('counts only selected, adjudicated contracts and keeps path coverage independent', () => {
  const totals = countAxes([
    { outcome: 'passed', contract: 'unobserved', coverage: 'uncovered', reason: 'no handback' },
    { outcome: 'failed', contract: 'passed', coverage: 'covered', reason: 'legal delivery, unusable text' },
    { outcome: 'blocked', contract: 'blocked', coverage: 'blocked', reason: 'missing dependency' },
  ]);
  expect(totals.contractObserved).toBe(1);
  expect(totals.contract.passed).toBe(1);
  expect(totals.outcome.failed).toBe(1);
  expect(totals.coverage.uncovered).toBe(1);
});

it('grades archived evidence without credit to unselected, altered or missing records', async () => {
  const { dir, path, manifest, cases } = await fixture();
  const original = await makeScorecard(manifest, 'historical-regrade', dir);
  expect(original.integrityErrors).toEqual([]);
  expect(original.selected).toBe(cases.length);
  expect(original.totals.contract.passed).toBe(cases.length);
  expect(original.unselected.length + original.selected).toBe(original.catalogSize);
  await writeFile(path, '{}');
  const altered = await makeScorecard(manifest, 'historical-regrade', dir);
  expect(altered.totals.contractObserved).toBe(0);
  expect(altered.integrityErrors.join(' ')).toContain('SHA-256');
  await rm(path);
  expect((await makeScorecard(manifest, 'historical-regrade', dir)).integrityErrors).not.toEqual([]);
});

it('refuses to replace missing or duplicate cases with a successful suite status', async () => {
  const { dir, path, manifest, cases } = await fixture();
  const bytes = JSON.stringify({ ok: true, cases: [cases[0], cases[0]] });
  await writeFile(path, bytes);
  manifest.results[0]!.evidence![0]!.sha256 = createHash('sha256').update(bytes).digest('hex');
  const result = await makeScorecard(manifest, 'live', dir);
  expect(result.totals.contractObserved).toBe(0);
  expect(result.integrityErrors).toHaveLength(2);
});

it('rejects a passing contract contradicted by the stored check', async () => {
  const { dir, path, manifest, cases } = await fixture();
  cases[0]!.checks[1]!.passed = false;
  const bytes = JSON.stringify({ ok: true, cases });
  await writeFile(path, bytes);
  manifest.results[0]!.evidence![0]!.sha256 = createHash('sha256').update(bytes).digest('hex');
  const result = await makeScorecard(manifest, 'historical-regrade', dir);
  expect(result.integrityErrors).toHaveLength(1);
  expect(result.totals.contract.passed).toBe(cases.length - 1);
});
