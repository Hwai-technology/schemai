import type { ProjectPolicy } from '../config/configManager';
import { CompatibilityMatrix } from '../licenses/compatibilityMatrix';
import { LicenseDetector, NO_LICENSE_LABEL, UNKNOWN_LICENSE_LABEL } from '../licenses/licenseDetector';
import { RiskEngine } from '../licenses/riskEngine';
import { AuthenticationError, GitHubApiError, NetworkError, RateLimitError } from '../network/errors';
import type { RateLimitResponse, RateLimitResult } from '../network/rateLimitHandler';
import { hasEnoughDistinctiveCode } from '../search/searchQuery';
import { SearchCandidateContent, SimilarityCalculator } from '../search/similarity';
import { LicenseInfo, NO_LICENSE, RepositoryInfo, RiskSeverity, SourceMatch, UNKNOWN_LICENSE } from '../types';

export type AnalysisStatus = 'ok' | 'not-signed-in' | 'too-short' | 'rate-limited' | 'offline' | 'not-checked';

/** Why GitHub was not searched although the user could have been: see AnalysisOutcome.notCheckedReason. */
export type NotCheckedReason = 'insufficient-code' | 'query-rejected';

/** One source the fragment was found in; maps 1:1 to AlertInput minus uri/range. */
export interface Finding {
  readonly severity: RiskSeverity;
  readonly license: string;
  readonly sourceRepo: string;
  readonly sourceUrl: string;
  /** From 0 to 1. */
  readonly similarity: number;
  readonly reason: string;
  /** Path of the matched file in sourceRepo; none for a license found in a header. */
  readonly sourcePath?: string;
}

export interface AnalysisOutcome {
  readonly status: AnalysisStatus;
  readonly findings: Finding[];
  /** When GitHub accepts requests again; only for 'rate-limited', when known. */
  readonly retryAt?: Date;
  /** Only for 'not-checked'. */
  readonly notCheckedReason?: NotCheckedReason;
}

/** The part of GitHubSearchClient the pipeline uses. */
export interface CandidateSearch {
  searchCandidates(query: string, maxResults?: number): Promise<readonly SearchCandidateContent[]>;
  /** License, fork flag and stars of a repository (GET /repos/{owner}/{repo}). */
  fetchRepositoryInfo(fullName: string): Promise<RepositoryInfo>;
  /** Only for a repository whose metadata could not be read. */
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

export interface AnalyzeOptions {
  /** Analyse fragments of any size (manual analyses); empty text is still skipped. */
  readonly ignoreMinLines?: boolean;
}

/** At most this many matches above the threshold (the most similar) get their repository metadata read. */
export const MAX_METADATA_CANDIDATES = 5;

const normalise = (license: string): string => license.trim().toUpperCase();

const countNonEmptyLines = (text: string): number =>
  text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;

/** How a license is shown to the user: its SPDX id, "No license" or "Unknown". */
export const displayLicense = (spdxId: string): string =>
  spdxId === NO_LICENSE ? NO_LICENSE_LABEL : spdxId === UNKNOWN_LICENSE ? UNKNOWN_LICENSE_LABEL : spdxId;

/**
 * Severity of reusing code under `spdxId` in a project with `policy`.
 *
 * The project's own license is always low, even if it is also restricted
 * (e.g. GPL-3.0 with the default list). Then the user's policy decides: a
 * restricted license is high and an allowed one is low. A license the policy does not
 * mention is classified by the CompatibilityMatrix: one that needs a manual
 * review (no license, weak copyleft, unknown) is medium, anything else high.
 * A license GitHub could not identify (UNKNOWN_LICENSE) is always medium.
 */
export function assessLicense(spdxId: string, policy: ProjectPolicy, sourceRepo: string): { severity: RiskSeverity; reason: string } {
  const risk = RiskEngine.evaluateRisk(
    { repository: sourceRepo, url: '', license: spdxId, similarity: 0 },
    {
      projectLicense: policy.projectLicense,
      allowedLicenses: [...policy.allowedLicenses],
      restrictedLicenses: [...policy.restrictedLicenses]
    }
  );
  const ownLicense = normalise(spdxId) === normalise(policy.projectLicense);
  const restricted =
    !ownLicense && policy.restrictedLicenses.some((license) => normalise(license) === normalise(spdxId));
  const needsReview = CompatibilityMatrix.evaluate(spdxId, policy.projectLicense).riskLevel === 'manual-review';

  const severity: RiskSeverity = restricted
    ? 'high'
    : risk.riskLevel === 'low'
      ? 'low'
      : needsReview
        ? 'medium'
        : 'high';

  if (spdxId === UNKNOWN_LICENSE) {
    // There is a license, but nobody (not even GitHub) identified it: a person has to read it.
    return {
      severity: 'medium',
      reason: `${sourceRepo} has a license GitHub could not identify; review it manually. ${risk.legalNotice}`
    };
  }

  const explanation = spdxId === NO_LICENSE && !restricted && risk.riskLevel !== 'low'
    ? `${sourceRepo} has no license: by default all rights are reserved, so reusing this code needs the author's permission.`
    : risk.reason;

  return { severity, reason: `${explanation} ${risk.legalNotice}` };
}

/** Keeps the best-scored match of each repository, preserving the order. */
const bestPerRepository = (matches: readonly SourceMatch[]): SourceMatch[] => {
  const seen = new Set<string>();
  return matches.filter((match) => {
    const key = match.repository.toLowerCase();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

/** A match and, when GitHub answered, the metadata of its repository. */
interface RankedMatch {
  readonly match: SourceMatch;
  readonly info?: RepositoryInfo;
}

/** Matches at most this far below the best similarity count as a tie (copies of the same code). */
export const SIMILARITY_TIE = 0.02;

/** Among tied matches: non-fork first, then most stars, then most similar. */
const compareCanonical = (a: Required<RankedMatch>, b: Required<RankedMatch>): number =>
  Number(a.info.fork) - Number(b.info.fork) ||
  b.info.stargazersCount - a.info.stargazersCount ||
  b.match.similarity - a.match.similarity;

/**
 * Orders matches (given most similar first) so the canonical origin of the
 * code comes first. Similarity decides: a less similar match never wins on
 * stars or fork status, or a popular repository with a similar file would
 * hide the real (e.g. GPL) source. Only matches within SIMILARITY_TIE of the
 * best one are copies of the same code; among them, a repository that
 * vendors or forks the code loses to the original (not a fork, more stars).
 * Tied matches without metadata keep their place; only those with metadata
 * are reordered among themselves.
 */
const canonicalOrder = (matches: readonly RankedMatch[]): RankedMatch[] => {
  if (matches.length === 0) {
    return [];
  }
  const best = matches[0].match.similarity;
  const tiedCount = matches.filter((ranked) => ranked.match.similarity >= best - SIMILARITY_TIE).length;
  const tied = matches.slice(0, tiedCount);
  const withInfo = tied.filter((ranked): ranked is Required<RankedMatch> => ranked.info !== undefined);
  const sorted = [...withInfo].sort(compareCanonical);
  let next = 0;
  return [...tied.map((ranked) => (ranked.info ? sorted[next++] : ranked)), ...matches.slice(tiedCount)];
};

/** Errors after which asking GitHub about other repositories cannot help. */
const stopsTheAnalysis = (error: unknown): boolean =>
  error instanceof RateLimitError || error instanceof AuthenticationError;

/**
 * Analyses a code fragment:
 * 1. too short -> nothing to do (manual analyses only skip empty text);
 * 2. an embedded license header -> reported as is, without network calls;
 * 3. fewer than 8 distinctive identifiers, or no query can be built -> not checked;
 * 4. otherwise GitHub code search -> similarity of each candidate file ->
 *    canonical source: the most similar match above the threshold, fork
 *    status and stars only breaking near ties (see canonicalOrder) -> its license -> risk for the user's policy. One
 *    fragment gives at most one finding: copies of the same code in other
 *    repositories are not separate sources.
 *
 * When GitHub cannot be asked (signed out, rate limited, offline) the status
 * says so: it is never reported as "no matches". Settings and policy are read
 * on every call, so changes apply without reloading the window.
 */
export class AnalysisPipeline {
  public constructor(private readonly deps: AnalysisPipelineDeps) {}

  public async analyze(text: string, _languageId: string, options: AnalyzeOptions = {}): Promise<AnalysisOutcome> {
    const minLines = options.ignoreMinLines ? 1 : this.deps.getMinLines();
    if (countNonEmptyLines(text) < minLines) {
      return { status: 'too-short', findings: [] };
    }

    const embedded = LicenseDetector.detectEmbeddedNotice(text);
    if (embedded) {
      const { severity, reason } = assessLicense(embedded.spdxId, this.deps.getPolicy(), embedded.repository);
      return {
        status: 'ok',
        findings: [
          {
            severity,
            license: displayLicense(embedded.spdxId),
            sourceRepo: embedded.repository,
            sourceUrl: embedded.url,
            similarity: embedded.similarity / 100,
            reason
          }
        ]
      };
    }

    if (!(await this.hasToken())) {
      return { status: 'not-signed-in', findings: [] };
    }

    // Too little distinctive code (imports, keywords, a few names), or nothing that may be sent
    // to GitHub: the code is not checked, which is never the same as "no source found".
    const query = SimilarityCalculator.buildOptimizedQuery(text);
    if (!query || !hasEnoughDistinctiveCode(text)) {
      return { status: 'not-checked', notCheckedReason: 'insufficient-code', findings: [] };
    }

    try {
      return { status: 'ok', findings: await this.searchFindings(text, query) };
    } catch (error) {
      if (error instanceof RateLimitError) {
        return { status: 'rate-limited', findings: [], retryAt: await this.retryTime(error) };
      }
      if (error instanceof AuthenticationError) {
        return { status: 'not-signed-in', findings: [] };
      }
      if (error instanceof GitHubApiError && error.status === 422) {
        // GitHub refused the query itself (validation): the code was not checked, GitHub is reachable.
        return { status: 'not-checked', notCheckedReason: 'query-rejected', findings: [] };
      }
      if (error instanceof NetworkError || error instanceof GitHubApiError) {
        return { status: 'offline', findings: [] };
      }
      throw error;
    }
  }

  private async searchFindings(text: string, query: string): Promise<Finding[]> {
    const matches = SimilarityCalculator.sortBySimilarity(
      (await this.deps.search.searchCandidates(query)).map((candidate) => ({
        repository: candidate.repository,
        url: candidate.url,
        path: candidate.path,
        similarity: SimilarityCalculator.containment(text, candidate.content)
      }))
    );
    const threshold = this.deps.getThreshold();
    const candidates = bestPerRepository(matches.filter((match) => match.similarity >= threshold))
      .slice(0, MAX_METADATA_CANDIDATES);
    if (candidates.length === 0) {
      return [];
    }

    const lookups = await Promise.allSettled(
      candidates.map((match) => this.deps.search.fetchRepositoryInfo(match.repository))
    );
    const stopped = lookups.find(
      (lookup): lookup is PromiseRejectedResult => lookup.status === 'rejected' && stopsTheAnalysis(lookup.reason)
    );
    if (stopped && lookups.every((lookup) => lookup.status === 'rejected')) {
      throw stopped.reason;
    }

    const ranked = canonicalOrder(
      candidates.map((match, index) => {
        const lookup = lookups[index];
        return { match, info: lookup.status === 'fulfilled' ? lookup.value : undefined };
      })
    );

    // The first source whose license is known is reported; a source whose metadata
    // failed gets its license on its own, and is skipped only if that fails too.
    // After a rate limit (or a rejected token) no more requests are made: only a
    // match tied with the best one whose metadata was already read may still be
    // reported. A less similar one could hide the real source, so the analysis
    // then ends as rate-limited.
    const best = ranked[0].match.similarity;
    let firstError: unknown;
    let stopError: unknown;
    for (const { match, info } of ranked) {
      if (stopError !== undefined && (!info || match.similarity < best - SIMILARITY_TIE)) {
        continue;
      }
      let license: LicenseInfo;
      try {
        license = info?.license ?? (await this.deps.search.fetchRepositoryLicense(match.repository));
      } catch (error) {
        if (stopsTheAnalysis(error)) {
          stopError = error;
        } else {
          firstError = firstError ?? error;
        }
        continue;
      }
      return [this.toFinding(match, license)];
    }
    throw stopError ?? firstError;
  }

  private toFinding(match: SourceMatch, license: LicenseInfo): Finding {
    const { severity, reason } = assessLicense(license.spdxId, this.deps.getPolicy(), match.repository);
    return {
      severity,
      license: displayLicense(license.spdxId),
      sourceRepo: match.repository,
      sourceUrl: match.url,
      sourcePath: match.path || undefined,
      similarity: match.similarity,
      reason
    };
  }

  /** A session that cannot be read (getSession rejects) counts as signed out, so the user is told. */
  private async hasToken(): Promise<boolean> {
    try {
      return Boolean(await this.deps.getToken());
    } catch {
      return false;
    }
  }

  private async retryTime(error: RateLimitError): Promise<Date | undefined> {
    const advice = await this.deps.rateLimit.handleRateLimit({ statusCode: error.status, headers: error.headers });
    if (advice.resetTime) {
      return advice.resetTime;
    }
    const retryAfter = error.headers['retry-after']?.trim();
    const retryAfterSeconds = retryAfter ? Number(retryAfter) : NaN;
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
      const now = this.deps.now?.() ?? new Date();
      return new Date(now.getTime() + retryAfterSeconds * 1000);
    }
    return undefined;
  }
}
