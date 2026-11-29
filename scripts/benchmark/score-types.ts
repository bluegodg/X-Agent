export interface CaseDefinition {
  suiteId: string;
  id: string;
  title: string;
  outcomeCriterion: string;
  contractCriterion: string;
  coverageCriterion: string;
}

export type Verdict = 'passed' | 'failed' | 'unobserved' | 'blocked';
export type Coverage = 'covered' | 'uncovered' | 'unobserved' | 'blocked';

export interface CaseGrade {
  outcome: Verdict;
  contract: Verdict;
  coverage: Coverage;
  reason: string;
  rawVerifier?: { status: 'passed' | 'failed' | 'unobserved'; error?: string };
}

export interface EvidenceRecord {
  path: string;
  record: any;
}
