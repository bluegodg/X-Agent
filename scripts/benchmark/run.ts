import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { OwnedProcessTree } from '../../src/runtime/adapters/execution/pi-process-tree.js';
import { caseCatalog, makeScorecard, validateCatalog, writeScorecard, type ScoreInput } from './scorecard.js';

interface Suite {
  id: string;
  kind: string;
  entry: string;
  args: string[];
  criteria: string[];
}
const workspace = process.cwd();
const specification = JSON.parse(await readFile(new URL('./suites.json', import.meta.url), 'utf8')) as {
  version: string;
  rules: string[];
  suites: Suite[];
};
const option = (name: string) =>
  process.argv.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
validateCatalog(specification.suites.map((suite) => suite.id));
if (process.argv.includes('--list')) {
  console.log(JSON.stringify({ ...specification, cases: caseCatalog }, null, 2));
} else {
  const selection = option('--only')?.split(',').filter(Boolean);
  if (selection && (!selection.length || new Set(selection).size !== selection.length))
    throw Error('--only must contain a nonempty list of distinct suite IDs');
  const suites = selection
    ? selection.map((id) => {
        const suite = specification.suites.find((suite) => suite.id === id);
        if (!suite) throw Error(`Unknown benchmark suite: ${id}`);
        return suite;
      })
    : specification.suites;
  const runDir = resolve(
    option('--run-dir') ?? `.x-agent-next/benchmarks/${new Date().toISOString().replaceAll(/[:.]/g, '-')}`,
  );
  const within = (path: string) => {
    const rel = relative(workspace, resolve(path));
    return (
      rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../')
    );
  };
  if (!within(runDir)) throw Error('Benchmark output must be within the project workspace');
  await mkdir(runDir, { recursive: true });
  try {
    await stat(join(runDir, 'run.json'));
    throw Error('Existing benchmark run cannot be overwritten; choose another run directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  async function sources(dir = 'src'): Promise<Record<string, string>> {
    const output: Record<string, string> = {};
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) Object.assign(output, await sources(path));
      else if (item.isFile()) output[path.replaceAll('\\', '/')] = hash(await readFile(path));
    }
    return output;
  }
  const frozen = await sources();
  const verifierSources = async () => ({ ...(await sources('scripts')), ...(await sources('tests')) });
  const verifierHashes = await verifierSources();
  const secrets = Object.entries(process.env)
    .filter(([key, value]) => /KEY|TOKEN|SECRET|PASSWORD/.test(key) && value && value.length > 7)
    .map(([, value]) => value!);
  const redact = (value: string) =>
    secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
  const manifest: ScoreInput & Record<string, any> = {
    version: specification.version,
    startedAt: new Date().toISOString(),
    runDir,
    rules: specification.rules,
    sourceHashes: frozen,
    verifierHashes,
    sourceStable: true,
    verifiersStable: true,
    node: process.version,
    platform: process.platform,
    model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    personalServicesTouched: false,
    selection: suites.map((suite) => suite.id),
    results: [],
  };
  await writeFile(
    join(runDir, 'suite-specification.json'),
    JSON.stringify({ ...specification, cases: caseCatalog }, null, 2),
    { flag: 'wx' },
  );
  const save = () => writeFile(join(runDir, 'run.json'), redact(JSON.stringify(manifest, null, 2)) + '\n');
  await save();
  for (const suite of suites) {
    const startedAt = new Date().toISOString();
    const suiteDir = join(runDir, suite.id);
    await mkdir(suiteDir, { recursive: true });
    const profilesFile = join(suiteDir, 'native-first-profiles.json');
    await writeFile(
      profilesFile,
      JSON.stringify({ profiles: { default: { managedWork: { jobs: false, subagents: false } } } }),
    );
    const entryBytes = await readFile(suite.entry);
    await writeFile(join(suiteDir, 'entry-snapshot.txt'), entryBytes);
    const args = suite.args.map((arg) => arg.replaceAll('{runDir}', runDir));
    const command = suite.entry.endsWith('.ts')
      ? ['--import', 'tsx', suite.entry, ...args]
      : [suite.entry, ...args];
    const result: ScoreInput['results'][number] & Record<string, any> = {
      ...suite,
      startedAt,
      command: [process.execPath, ...command],
      status: 'running',
      entrySha256: hash(entryBytes),
      isolatedProfile: profilesFile,
    };
    manifest.results.push(result);
    await save();
    console.log(JSON.stringify({ suite: suite.id, phase: 'started', runDir }));
    let output = '';
    const child = spawn(process.execPath, command, {
      cwd: workspace,
      env: {
        ...process.env,
        X_AGENT_MEMORY_URL: 'http://127.0.0.1:9',
        X_AGENT_PI_PROFILES_FILE: profilesFile,
        X_AGENT_NODE_PI_PROFILES_FILE: profilesFile,
        X_AGENT_PI_PROFILE: 'default',
        X_AGENT_NODE_PI_PROFILE: 'default',
        X_AGENT_PI_AGENT_DIR: '',
        X_AGENT_NODE_PI_AGENT_DIR: '',
        X_AGENT_PI_WORKSPACE_DIR: '',
        X_AGENT_NODE_PI_WORKSPACE_DIR: '',
        X_AGENT_WORKER_HARNESS: 'pi',
        X_AGENT_DSH_ENABLED: 'false',
        X_AGENT_NODE_DSH_ENABLED: 'false',
        X_AGENT_SMOKE_CASES: '',
        X_AGENT_NATURAL_CASES: '',
        BENCHMARK_EVIDENCE_DIR: suiteDir,
      },
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tree = new OwnedProcessTree(child);
    const append = (part: Buffer) => {
      output += part.toString();
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const progress = setInterval(
      () =>
        console.log(
          JSON.stringify({
            suite: suite.id,
            phase: 'running',
            elapsedSeconds: Math.round((Date.now() - Date.parse(startedAt)) / 1000),
          }),
        ),
      30_000,
    );
    const exitCode = await new Promise<number | null>((done) => {
      child.once('error', (error) => {
        output += `\n${error.stack ?? error}\n`;
        done(null);
      });
      child.once('close', done);
    });
    clearInterval(progress);
    // Descendants of this exact process only; do not stop other local services.
    try {
      if (await tree.alive()) await tree.stop();
    } catch (error) {
      result.cleanupError = String(error);
    }
    const logFile = join(runDir, `${suite.id}.log`);
    await writeFile(logFile, redact(output));
    result.logFile = logFile;
    result.exitCode = exitCode;
    result.finishedAt = new Date().toISOString();
    result.elapsedMs = Date.parse(result.finishedAt) - Date.parse(startedAt);
    result.evidence = [];
    for (const match of output.matchAll(/"(?:evidence|evidenceFile|root)"\s*:\s*("(?:\\.|[^"\\])*")/g)) {
      let path = JSON.parse(match[1]!) as string;
      if (!path.endsWith('.json')) path = join(path, 'evidence.json');
      path = resolve(path);
      if (!within(path) || result.evidence.some((item: any) => item.path === path)) continue;
      if (
        ['state-contracts', 'async-contracts'].includes(suite.id) &&
        path !== join(suiteDir, 'evidence.json')
      )
        continue;
      try {
        if ((await stat(path)).mtimeMs + 1 < Date.parse(startedAt)) continue;
        const content = await readFile(path, 'utf8');
        const record = JSON.parse(content);
        result.evidence.push({
          path,
          sha256: hash(content),
          ok: record.ok ?? record.passed,
          cases: record.cases,
          checks: record.checks,
          error: record.error,
        });
      } catch {
        /* A printed per-case directory need not own a suite evidence file. */
      }
    }
    if (suite.id === 'regression') {
      try {
        const report = JSON.parse(await readFile(join(runDir, 'regression.json'), 'utf8'));
        result.regression = {
          success: report.success,
          passed: report.numPassedTests,
          failed: report.numFailedTests,
          pending: report.numPendingTests,
        };
      } catch {
        result.regression = { success: false, error: 'Regression reporter did not produce JSON' };
      }
    }
    const sufficientEvidence =
      suite.kind === 'static'
        ? true
        : suite.id === 'regression'
          ? result.regression?.success === true &&
            result.regression.failed === 0 &&
            result.regression.passed > 0 &&
            result.regression.pending === 0
          : result.evidence.length > 0 && result.evidence.every((item: any) => item.ok === true);
    if (!sufficientEvidence)
      result.evidenceError = 'Required current-run successful evidence is missing or failed';
    result.status = exitCode === 0 && !result.cleanupError && sufficientEvidence ? 'passed' : 'failed';
    const now = await sources();
    if (JSON.stringify(now) !== JSON.stringify(frozen)) {
      manifest.sourceStable = false;
      result.status = 'invalid-source-changed';
    }
    if (JSON.stringify(await verifierSources()) !== JSON.stringify(verifierHashes)) {
      manifest.verifiersStable = false;
      result.status = 'invalid-verifier-changed';
    }
    await save();
    console.log(
      JSON.stringify({
        suite: suite.id,
        phase: result.status,
        exitCode,
        elapsedMs: result.elapsedMs,
        evidence: result.evidence.map((item: any) => item.path),
      }),
    );
    if (!manifest.sourceStable || manifest.verifiersStable === false) break;
  }
  manifest.finishedAt = new Date().toISOString();
  manifest.ok =
    manifest.sourceStable &&
    manifest.verifiersStable !== false &&
    manifest.results.every((result: any) => result.status === 'passed');
  const scorecard = await makeScorecard(manifest, 'live');
  await writeScorecard(runDir, scorecard, redact);
  manifest.suitesOk = manifest.ok;
  manifest.scorecard = {
    path: join(runDir, 'scorecard.json'),
    mode: scorecard.mode,
    selected: scorecard.selected,
    totals: scorecard.totals,
    integrityErrors: scorecard.integrityErrors,
  };
  manifest.ok &&=
    scorecard.integrityErrors.length === 0 &&
    scorecard.totals.contract.failed === 0 &&
    scorecard.totals.outcome.failed === 0;
  await save();
  console.log(
    JSON.stringify({ ok: manifest.ok, manifest: join(runDir, 'run.json'), scorecard: manifest.scorecard }),
  );
  if (!manifest.ok) process.exitCode = 1;
}
