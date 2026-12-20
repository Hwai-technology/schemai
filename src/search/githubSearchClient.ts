import { LicenseDetector, NO_LICENSE_LABEL, UNKNOWN_LICENSE_LABEL } from '../licenses/licenseDetector';
import { AuthenticationError, GitHubApiError, NetworkError, RateLimitError } from '../network/errors';
import type { HttpRequester, HttpResponse } from '../network/httpRequester';
import { RateLimitHandler } from '../network/rateLimitHandler';
import { LicenseInfo, NO_LICENSE, RepositoryInfo, SourceMatch, UNKNOWN_LICENSE } from '../types';
import { buildSearchQuery } from './searchQuery';
import type { SearchCandidateContent } from './similarity';

export type HttpFetcher = (
    url: string,
    options?: { headers?: Record<string, string> }
) => Promise<any>;

/** Returns the current GitHub token, or undefined when the user is signed out. */
export type TokenProvider = () => Promise<string | undefined>;

const GITHUB_API = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
/** GitHub rejects API requests that carry no User-Agent. */
const USER_AGENT = 'SchemAI-VSCode-Extension';

interface CodeSearchItem {
    path?: string;
    url?: string;
    html_url?: string;
    repository?: { full_name?: string };
}

/** Encodes every segment of a repository path, keeping the slashes. */
const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** The commit a code search item was indexed at, from the `ref` query of its API url. */
const refOf = (itemUrl: string | undefined): string | undefined => {
    if (!itemUrl) {
        return undefined;
    }
    try {
        return new URL(itemUrl).searchParams.get('ref') ?? undefined;
    } catch {
        return undefined;
    }
};

/**
 * The license of a GitHub API answer: none (null) is NO_LICENSE; one GitHub
 * could not identify (NOASSERTION or no SPDX id) is UNKNOWN_LICENSE.
 */
const toLicenseInfo = (license: { name?: string; spdx_id?: string | null } | null | undefined): LicenseInfo => {
    if (license && (!license.spdx_id || license.spdx_id === 'NOASSERTION')) {
        // The repository has a license, GitHub just could not tell which one.
        return { spdxId: UNKNOWN_LICENSE, name: UNKNOWN_LICENSE_LABEL };
    }
    const parsed = LicenseDetector.parseRepoMetadataLicense({
        license: license ? { name: license.name, spdx_id: license.spdx_id ?? undefined } : null
    });
    return parsed.spdxId === NO_LICENSE
        ? { spdxId: NO_LICENSE, name: NO_LICENSE_LABEL }
        : { spdxId: parsed.spdxId, name: parsed.licenseName };
};

const rateLimits = new RateLimitHandler();

/**
 * 429 always; 403 only when GitHub says a limit was hit: no primary quota
 * left (RateLimitHandler.isRateLimited) or a secondary limit, announced by
 * its message or a retry-after header. Other 403s are plain refusals.
 */
const isRateLimitResponse = (response: HttpResponse): boolean =>
    rateLimits.isRateLimited(response.status, response.headers) ||
    (response.status === 403 &&
        (response.headers['retry-after'] !== undefined || /secondary rate limit/i.test(response.body)));

export class GitHubSearchClient {
    /** License per repository (lower-case full name), kept for the whole session. */
    private readonly licenseCache = new Map<string, Promise<LicenseInfo>>();
    /** Metadata per repository (lower-case full name), kept for the whole session. */
    private readonly repositoryCache = new Map<string, Promise<RepositoryInfo>>();

    constructor(
        private readonly token: string | TokenProvider,
        private readonly fetcher?: HttpFetcher,
        private readonly requester?: HttpRequester
    ) {}

    public static buildSearchUrl(query: string): string {
        return `${GITHUB_API}/search/code?q=${encodeURIComponent(query)}`;
    }

    public async searchCode(codeSnippet: string): Promise<SourceMatch[]> {
        // Same secret-free query as the search pipeline: no strings, comments or credentials.
        const query = buildSearchQuery(codeSnippet);
        if (!query || !this.fetcher) {
            return [];
        }

        const url = GitHubSearchClient.buildSearchUrl(query);
        const response = await this.fetcher(url, {
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${await this.resolveToken()}`
            }
        });

        const items = Array.isArray(response?.items) ? response.items : [];
        return items.map((item: any): SourceMatch => ({
            repository: item.repository?.full_name ?? item.full_name ?? item.name ?? '',
            url: item.html_url ?? item.repository?.html_url ?? '',
            path: item.path ?? item.name ?? '',
            similarity: typeof item.similarity === 'number' ? item.similarity : 0
        }));
    }

    /**
     * Searches GitHub code and downloads every matching file, so the caller can
     * score its similarity with the pasted fragment. Items whose content cannot
     * be downloaded (deleted, moved, too large...) are skipped; rate limits and
     * network failures are thrown, never turned into "no matches".
     */
    public async searchCandidates(query: string, maxResults = 5): Promise<SearchCandidateContent[]> {
        const token = await this.requireToken();
        const searchUrl = `${GitHubSearchClient.buildSearchUrl(query)}&per_page=${maxResults}`;
        const response = await this.get(searchUrl, token, 'application/vnd.github+json');
        this.throwOnError(response);

        const body = this.parseJson(response) as { items?: unknown };
        const items = (Array.isArray(body.items) ? body.items : []) as CodeSearchItem[];

        const candidates = await Promise.all(items.map((item) => this.downloadCandidate(item, token)));
        return candidates.filter((candidate): candidate is SearchCandidateContent => candidate !== undefined);
    }

    /**
     * License of a repository from `/repos/{full_name}/license`. A repository
     * without a license (404 or license null) gets NO_LICENSE; one whose
     * license GitHub could not identify (NOASSERTION) gets UNKNOWN_LICENSE. Cached per repository for the
     * session; failures are not cached.
     */
    public fetchRepositoryLicense(fullName: string): Promise<LicenseInfo> {
        const key = fullName.toLowerCase();
        const cached = this.licenseCache.get(key);
        if (cached) {
            return cached;
        }

        const pending = this.requestRepositoryLicense(fullName);
        this.licenseCache.set(key, pending);
        pending.catch(() => this.licenseCache.delete(key));
        return pending;
    }

    /**
     * License, fork flag and stars of a repository from `GET /repos/{full_name}`,
     * used to tell the original of some code from the repositories that vendored
     * it. The license follows the same rules as fetchRepositoryLicense. Cached
     * per repository for the session; failures are not cached.
     */
    public fetchRepositoryInfo(fullName: string): Promise<RepositoryInfo> {
        const key = fullName.toLowerCase();
        const cached = this.repositoryCache.get(key);
        if (cached) {
            return cached;
        }

        const pending = this.requestRepositoryInfo(fullName);
        this.repositoryCache.set(key, pending);
        pending.catch(() => this.repositoryCache.delete(key));
        return pending;
    }

    private async requestRepositoryInfo(fullName: string): Promise<RepositoryInfo> {
        const token = await this.requireToken();
        const response = await this.get(`${GITHUB_API}/repos/${encodePath(fullName)}`, token, 'application/vnd.github+json');
        this.throwOnError(response);

        const body = this.parseJson(response) as {
            fork?: unknown;
            stargazers_count?: unknown;
            license?: { name?: string; spdx_id?: string | null } | null;
        };
        return {
            license: toLicenseInfo(body.license),
            fork: body.fork === true,
            stargazersCount: typeof body.stargazers_count === 'number' ? body.stargazers_count : 0
        };
    }

    private async requestRepositoryLicense(fullName: string): Promise<LicenseInfo> {
        const token = await this.requireToken();
        const response = await this.get(
            `${GITHUB_API}/repos/${encodePath(fullName)}/license`,
            token,
            'application/vnd.github+json'
        );

        if (response.status === 404) {
            return { spdxId: NO_LICENSE, name: NO_LICENSE_LABEL };
        }
        this.throwOnError(response);

        const body = this.parseJson(response) as { license?: { name?: string; spdx_id?: string | null } | null };
        return toLicenseInfo(body.license);
    }

    private async downloadCandidate(item: CodeSearchItem, token: string): Promise<SearchCandidateContent | undefined> {
        const repository = item.repository?.full_name;
        const path = item.path;
        if (!repository || !path) {
            return undefined;
        }

        const ref = refOf(item.url);
        const contentsUrl =
            `${GITHUB_API}/repos/${encodePath(repository)}/contents/${encodePath(path)}` +
            (ref ? `?ref=${encodeURIComponent(ref)}` : '');
        const response = await this.get(contentsUrl, token, 'application/vnd.github.raw');

        // Rate limits and a rejected token stop the analysis; any other refusal
        // (a 403 on one file, 404, 451...) only skips this file.
        if (response.status === 401 || isRateLimitResponse(response)) {
            this.throwOnError(response);
        }
        if (response.status < 200 || response.status >= 300) {
            return undefined;
        }

        return {
            repository,
            url: item.html_url ?? `https://github.com/${repository}/blob/${ref ?? 'HEAD'}/${path}`,
            path,
            content: response.body
        };
    }

    private async get(url: string, token: string, accept: string): Promise<HttpResponse> {
        if (!this.requester) {
            throw new Error('GitHubSearchClient: no HTTP requester configured.');
        }
        try {
            return await this.requester(url, {
                headers: {
                    Accept: accept,
                    Authorization: `Bearer ${token}`,
                    'X-GitHub-Api-Version': GITHUB_API_VERSION,
                    'User-Agent': USER_AGENT
                }
            });
        } catch (error) {
            throw new NetworkError('Could not reach GitHub.', error);
        }
    }

    private throwOnError(response: HttpResponse): void {
        if (response.status >= 200 && response.status < 300) {
            return;
        }
        if (response.status === 401) {
            throw new AuthenticationError();
        }
        if (isRateLimitResponse(response)) {
            throw new RateLimitError(response.status, response.headers);
        }
        throw new GitHubApiError(response.status);
    }

    private parseJson(response: HttpResponse): Record<string, unknown> {
        try {
            const parsed: unknown = JSON.parse(response.body);
            if (parsed && typeof parsed === 'object') {
                return parsed as Record<string, unknown>;
            }
        } catch {
            // falls through to the error below
        }
        throw new GitHubApiError(response.status, 'GitHub returned an unexpected response body.');
    }

    private async resolveToken(): Promise<string | undefined> {
        return typeof this.token === 'function' ? this.token() : this.token;
    }

    private async requireToken(): Promise<string> {
        const token = await this.resolveToken();
        if (!token) {
            throw new AuthenticationError('Not signed in to GitHub.');
        }
        return token;
    }
}
