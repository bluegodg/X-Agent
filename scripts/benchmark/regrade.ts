import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { makeScorecard, writeScorecard, type ScoreInput } from './scorecard.js';

const source = process.argv[2];
if (!source || process.argv.length !== 3) throw Error('Usage: pnpm benchmark:regrade <original run.json>');
const manifestPath = resolve(source);
const bytes = await readFile(manifestPath);
const manifest = JSON.parse(bytes.toString('utf8')) as ScoreInput;
if (
  !['1.3.1', '1.4.0'].includes(manifest.version) ||
  !Array.isArray(manifest.results) ||
  !Array.isArray(manifest.selection) ||
  !manifest.finishedAt
)
  throw Error('Expected a completed 1.3.1 or 1.4.0 run manifest');
const report = await makeScorecard(manifest, 'historical-regrade');
const root = resolve('.x-agent-next/benchmarks');
await mkdir(root, { recursive: true });
const dir = await mkdtemp(join(root, 'v1.4.0-regrade-'));
await writeScorecard(dir, report);
const graderHashes = Object.fromEntries(
  await Promise.all(
    [
      'scorecard.ts',
      'legacy-cases.ts',
      'material-collaboration-deliveries.ts',
      'state-contracts-cases.ts',
      'async-contracts-cases.ts',
    ].map(async (file) => [
      file,
      createHash('sha256')
        .update(await readFile(new URL(file, import.meta.url)))
        .digest('hex'),
    ]),
  ),
);
await writeFile(
  join(dir, 'origin.json'),
  JSON.stringify(
    {
      manifestPath,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      gradingVersion: report.version,
      graderHashes,
      regradedAt: new Date().toISOString(),
    },
    null,
    2,
  ) + '\n',
);
console.log(
  JSON.stringify({
    mode: report.mode,
    selected: report.selected,
    totals: report.totals,
    integrityErrors: report.integrityErrors,
    scorecard: join(dir, 'scorecard.md'),
  }),
);
if (report.integrityErrors.length) process.exitCode = 1;
