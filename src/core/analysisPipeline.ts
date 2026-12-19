import type { ProjectPolicy } from '../config/configManager';
import type { RateLimitResponse, RateLimitResult } from '../network/rateLimitHandler';
import type { SearchCandidateContent } from '../search/similarity';
import type { LicenseInfo, RiskSeverity } from '../types';

export type AnalysisStatus = 'ok' | 'not-signed-in' | 'too-short' | 'rate-limited' | 'offline';

/** One source the fragment was found in; maps 1:1 to AlertInput minus uri/range. */
export interface Finding {
  readonly severity: RiskSeverity;
  readonly license: string;
  readonly sourceRepo: string;
  readonly sourceUrl: string;
  /** From 0 to 1. */
  readonly similarity: number;
  readonly reason: string;
}

export interface AnalysisOutcome {
  readonly status: AnalysisStatus;
  readonly findings: Finding[];
  /** When GitHub accepts requests again; only for 'rate-limited', when known. */
  readonly retryAt?: Date;
}

/** The part of GitHubSearchClient the pipeline uses. */
export interface CandidateSearch {
  searchCandidates(query: string, maxResults?: number): Promise<readonly SearchCandidateContent[]>;
  fetchRepositoryLicense(fullName: string): Promise<LicenseInfo>;
}

/** The part of RateLimitHandler the pipeline uses. */
export interface RateLimitAdvisor {
  handleRateLimit(response: RateLimitResponse): Promise<RateLimitResult>;
}

export interface AnalysisPipelineDeps {
  readonly search: CandidateSearch;
  getPolicy(): ProjectPolicy;
  getThreshold(): number;
  getMinLines(): number;
  getToken(): Promise<string | undefined>;
  readonly rateLimit: RateLimitAdvisor;
  /** Clock used to turn a Retry-After header into a time; defaults to the system clock. */
  readonly now?: () => Date;
}

/** At most this many matched repositories get their license fetched per analysis. */
export const MAX_LICENSED_MATCHES = 3;

export class AnalysisPipeline {
  public constructor(private readonly deps: AnalysisPipelineDeps) {}

  public async analyze(_text: string, _languageId: string): Promise<AnalysisOutcome> {
    void this.deps;
    throw new Error('Not implemented');
  }
}
