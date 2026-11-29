import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { asyncContractCases } from './async-contracts-cases.js';
import { gradeLegacyCase, legacyCases, promotedCases } from './legacy-cases.js';
import { stateContractCases } from './state-contracts-cases.js';
import type { CaseDefinition, CaseGrade, EvidenceRecord } from './score-types.js';

export const caseCatalog: CaseDefinition[] = [
  ...legacyCases,
  ...promotedCases,
  ...asyncContractCases,
  ...stateContractCases,
];
const newSuites = new Set(['state-contracts', 'async-contracts']);
const verdicts = new Set(['passed', 'failed', 'unobserved', 'blocked']);
const coverageStates = new Set(['covered', 'uncovered', 'unobserved', 'blocked']);

export interface EvidenceRef {
  path: string;
  sha256: string;
  ok?: boolean;
  cases?: unknown;
  checks?: unknown;
  error?: unknown;
}

interface SuiteResult {
  id: string;
  status: string;
  evidence?: EvidenceRef[];
}

export interface ScoreInput {
  version: string;
  startedAt: string;
  finishedAt?: string;
  sourceStable: boolean;
  verifiersStable: boolean;
  selection: string[];
  results: SuiteResult[];
}

export function validateCatalog(suiteIds: string[], catalog = caseCatalog) {
  const keys = new Set<string>();
  for (const entry of catalog) {
    const key = entry.suiteId + '/' + entry.id;
    if (
      !suiteIds.includes(entry.suiteId) ||
      keys.has(key) ||
      ![
        entry.id,
        entry.title,
        entry.outcomeCriterion,
        entry.contractCriterion,
        entry.coverageCriterion,
      ].every((value) => typeof value === 'string' && value.trim().length > 0)
    ) {
      throw Error('Invalid benchmark case definition: ' + key);
    }
    keys.add(key);
  }
}

function unknown(reason: string): CaseGrade {
  return { outcome: 'unobserved', contract: 'unobserved', coverage: 'unobserved', reason };
}

function validGrade(value: CaseGrade): boolean {
  return Boolean(
    value &&
    verdicts.has(value.outcome) &&
    verdicts.has(value.contract) &&
    coverageStates.has(value.coverage) &&
    typeof value.reason === 'string' &&
    value.reason.trim(),
  );
}

export function countAxes(rows: CaseGrade[]) {
  const outcome = { passed: 0, failed: 0, unobserved: 0, blocked: 0 };
  const contract = { ...outcome };
  const coverage = { covered: 0, uncovered: 0, unobserved: 0, blocked: 0 };
  for (const row of rows) {
    outcome[row.outcome]++;
    contract[row.contract]++;
    coverage[row.coverage]++;
  }
  return { outcome, contract, coverage, contractObserved: contract.passed + contract.failed };
}

export async function makeScorecard(
  manifest: ScoreInput,
  mode: 'live' | 'historical-regrade',
  workspace = process.cwd(),
) {
  const selection = new Set(manifest.selection);
  const integrityErrors: string[] = [];
  const cases: (CaseDefinition & CaseGrade & { evidence: { path: string; sha256: string }[] })[] = [];
  const selectedCases = caseCatalog.filter((item) => selection.has(item.suiteId));
  for (const suiteId of selection) {
    const definitions = selectedCases.filter((item) => item.suiteId === suiteId);
    if (!definitions.length) continue;
    const result = manifest.results.find((item) => item.id === suiteId);
    const evidence: EvidenceRecord[] = [];
    let invalid: string | undefined;
    if (!manifest.sourceStable || !manifest.verifiersStable || result?.status.startsWith('invalid-')) {
      invalid = '运行中源码或验证器改变，不能作为同一配置的成绩。';
    } else {
      for (const ref of result?.evidence ?? []) {
        try {
          const path = resolve(workspace, ref.path);
          const inside = relative(workspace, path);
          if (
            !inside ||
            inside === '..' ||
            inside.startsWith('..\\') ||
            inside.startsWith('../') ||
            isAbsolute(inside)
          )
            throw Error('Evidence outside workspace');
          const bytes = await readFile(path);
          if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256)
            throw Error('Evidence SHA-256 mismatch');
          evidence.push({ path, record: JSON.parse(bytes.toString('utf8')) });
        } catch (error) {
          invalid = String(error);
          break;
        }
      }
    }
    if (result?.status === 'passed' && !evidence.length && !invalid) invalid = '已通过套件缺少原始证据。';
    const records = newSuites.has(suiteId) ? evidence.flatMap((raw) => raw.record.cases ?? []) : [];
    if (records.some((record) => !definitions.some((def) => def.id === record?.id)))
      invalid = '原始证据含清单外场景。';
    if (invalid) integrityErrors.push(suiteId + ': ' + invalid);
    for (const def of definitions) {
      let grade: CaseGrade;
      if (result?.status === 'blocked' && !invalid && !evidence.length) {
        grade = {
          outcome: 'blocked',
          contract: 'blocked',
          coverage: 'blocked',
          reason: '执行器明确记录了本套环境阻塞。',
        };
      } else if (invalid || !result || !evidence.length) {
        grade = unknown(invalid ?? '本套没有可校验的逐项执行证据。');
      } else {
        try {
          if (newSuites.has(suiteId)) {
            const matches = records.filter((row) => row.id === def.id);
            if (matches.length !== 1) throw Error('缺少唯一的结构化场景证据。');
            const row = matches[0];
            for (const axis of ['outcome', 'contract'] as const) {
              const checks = (Array.isArray(row.checks) ? row.checks : []).filter(
                (check: { axis?: string }) => check.axis === axis,
              );
              const anyFailure = checks.some((check: { passed?: boolean }) => check.passed === false);
              if (
                (row[axis] === 'passed' &&
                  (!checks.length ||
                    !checks.every((check: { passed?: boolean }) => check.passed === true))) ||
                (anyFailure && row[axis] !== 'failed') ||
                (row[axis] === 'failed' && !anyFailure)
              ) {
                throw Error(axis + ' 判分缺少相应的检查证据或与其矛盾。');
              }
            }
            grade = {
              outcome: row.outcome,
              contract: row.contract,
              coverage: row.coverage,
              reason: row.reason,
            };
          } else {
            grade = gradeLegacyCase(def, result, evidence);
          }
          if (!validGrade(grade)) throw Error('验证器没有给出有效的逐轴判断。');
        } catch (error) {
          integrityErrors.push(suiteId + '/' + def.id + ': ' + String(error));
          grade = unknown('评分失败：' + String(error));
        }
      }
      cases.push({
        ...def,
        ...grade,
        evidence: result?.evidence?.map(({ path, sha256 }) => ({ path, sha256 })) ?? [],
      });
    }
  }
  return {
    version: '1.4.0',
    mode,
    sourceVersion: manifest.version,
    sourceStartedAt: manifest.startedAt,
    sourceFinishedAt: manifest.finishedAt,
    catalogSize: caseCatalog.length,
    selected: selectedCases.length,
    unselected: caseCatalog
      .filter((item) => !selection.has(item.suiteId))
      .map((item) => item.suiteId + '/' + item.id),
    totals: countAxes(cases),
    integrityErrors,
    cases,
  };
}

export async function writeScorecard(
  dir: string,
  report: Awaited<ReturnType<typeof makeScorecard>>,
  redact: (value: string) => string = (value) => value,
) {
  const { outcome, contract, coverage, contractObserved } = report.totals;
  const cell = (value: string) => value.replace(/\|/g, '&#124;').replace(/[\r\n]+/g, ' ');
  const lines = [
    '# X-Agent Benchmark ' + report.version,
    '',
    (report.mode === 'live' ? '本轮实测' : '历史证据离线重判') +
      ' · 原始版本 ' +
      report.sourceVersion +
      ' · 选中 ' +
      report.selected +
      '/' +
      report.catalogSize +
      ' 项 · 起点 ' +
      report.sourceStartedAt,
    '',
    '| 判分 | 通过／命中 | 失败／未命中 | 缺证 | 阻塞 |',
    '|---|---:|---:|---:|---:|',
    '| 用户或使用方结果 | ' +
      [outcome.passed, outcome.failed, outcome.unobserved, outcome.blocked].join(' | ') +
      ' |',
    '| 程序契约 | ' +
      [contract.passed, contract.failed, contract.unobserved, contract.blocked].join(' | ') +
      ' |',
    '| 目标路径覆盖 | ' +
      [coverage.covered, coverage.uncovered, coverage.unobserved, coverage.blocked].join(' | ') +
      ' |',
    '',
    '契约已判定 ' +
      contractObserved +
      ' 项。未选场景 ' +
      report.unselected.length +
      ' 项。套件进程状态和静态检查另见原始 run.json。',
    '',
    '| 场景 | 使用方结果 | 契约 | 目标路径 | 原逐项验证 | 依据 | 运行记录 |',
    '|---|---|---|---|---|---|---|',
    ...report.cases.map(
      (row) =>
        '| ' +
        [
          row.suiteId + '/' + row.id + ' · ' + row.title,
          row.outcome,
          row.contract,
          row.coverage,
          row.rawVerifier?.status ?? '—',
          row.reason,
          row.evidence
            .map(
              (ref, index) =>
                '[证据' + (index + 1) + '](<' + relative(dir, ref.path).replaceAll('\\', '/') + '>)',
            )
            .join(' ') || '—',
        ]
          .map(cell)
          .join(' | ') +
        ' |',
    ),
  ];
  if (report.integrityErrors.length)
    lines.push('', '## 证据校验异常', '', ...report.integrityErrors.map((e) => '- ' + e));
  await writeFile(join(dir, 'scorecard.json'), redact(JSON.stringify(report, null, 2)) + '\n', {
    flag: 'wx',
  });
  await writeFile(join(dir, 'scorecard.md'), redact(lines.join('\n')) + '\n', { flag: 'wx' });
}
