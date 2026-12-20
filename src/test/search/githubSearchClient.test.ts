import * as assert from 'assert';
import { GitHubSearchClient } from '../../search/githubSearchClient';
import { mockGitHubSearchResults } from '../mocks/githubSearch.mock'; // Adjust path to where Yunus put githubSearch.mock.ts
import { NO_LICENSE, SourceMatch, UNKNOWN_LICENSE } from '../../types';
import { AuthenticationError, GitHubApiError, NetworkError, RateLimitError } from '../../network/errors';
import type { HttpRequestOptions, HttpResponse } from '../../network/httpRequester';
import { NO_LICENSE_LABEL, UNKNOWN_LICENSE_LABEL } from '../../licenses/licenseDetector';

describe('HU-07 T2: GitHubSearchClient Code Search & Mapping', () => {
    it('calls the /search/code endpoint with the Authorization header and returns SourceMatch[]', async () => {
        let capturedUrl = '';
        let capturedHeaders: Record<string, string> | undefined;

        // Wrap Yunus's mock data in a mock fetcher that inspects the endpoint and headers
        const mockFetcher = async (url: string, options?: { headers?: Record<string, string> }) => {
            capturedUrl = url;
            capturedHeaders = options?.headers;
            return mockGitHubSearchResults;
        };

        const client = new GitHubSearchClient('ghp_testSecretToken123', mockFetcher);
        const snippet = `
            // Comment line
            {
                const alphaServiceInstance = createAlphaService(configuration);
                const betaRepositoryClient = createBetaRepositoryClient(alphaServiceInstance);
                const gammaExecutionResult = await betaRepositoryClient.executeSearchQuery();
            }
        `;

        const results: SourceMatch[] = await client.searchCode(snippet);

        // 1. Verify it hits the code search endpoint (/search/code)
        assert.ok(
            capturedUrl.startsWith('https://api.github.com/search/code?q='),
            `Expected code search URL, got: ${capturedUrl}`
        );

        // 2. Verify it sends the Authorization header
        assert.ok(capturedHeaders, 'Headers must be provided');
        assert.strictEqual(
            capturedHeaders?.['Authorization'],
            'Bearer ghp_testSecretToken123',
            'Must include Bearer Authorization header'
        );

        // 3. Verify it returns SourceMatch[] mapped from Yunus's mock items
        assert.strictEqual(results.length, 2, 'Should return 2 SourceMatch items from mock');
        assert.strictEqual(results[0].repository, 'test-user/schema-demo');
        assert.strictEqual(results[0].url, 'https://github.com/test-user/schema-demo');
    });
});

// ---------------------------------------------------------------------------
// HU-07: search pipeline (searchCandidates / fetchRepositoryLicense)
// ---------------------------------------------------------------------------

interface RecordedRequest {
    url: string;
    headers: Record<string, string>;
}

type Route = (url: string) => HttpResponse | Error | undefined;

const ok = (body: unknown, headers: Record<string, string> = {}): HttpResponse => ({
    status: 200,
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body)
});

const status = (code: number, headers: Record<string, string> = {}): HttpResponse => ({
    status: code,
    headers,
    body: JSON.stringify({ message: `HTTP ${code}` })
});

/** Fake HTTP layer: answers each URL from the routes and records every request. */
const fakeRequester = (...routes: Route[]) => {
    const requests: RecordedRequest[] = [];
    const requester = async (url: string, options?: HttpRequestOptions): Promise<HttpResponse> => {
        requests.push({ url, headers: { ...(options?.headers ?? {}) } });
        for (const route of routes) {
            const answer = route(url);
            if (answer instanceof Error) {
                throw answer;
            }
            if (answer) {
                return answer;
            }
        }
        return status(404);
    };
    return { requester, requests };
};

const searchItem = (fullName: string, path: string, sha = 'abc123') => ({
    name: path.split('/').pop(),
    path,
    sha: 'blobsha',
    url: `https://api.github.com/repositories/1/contents/${path}?ref=${sha}`,
    html_url: `https://github.com/${fullName}/blob/${sha}/${path}`,
    repository: { full_name: fullName, html_url: `https://github.com/${fullName}` }
});

const isSearch = (url: string) => url.startsWith('https://api.github.com/search/code?');
const isContents = (url: string) => url.includes('/contents/');

describe('HU-07: GitHubSearchClient.searchCandidates', () => {
    it('calls /search/code with the encoded query, per_page and the GitHub headers', async () => {
        const { requester, requests } = fakeRequester(
            (url) => (isSearch(url) ? ok({ total_count: 0, items: [] }) : undefined)
        );
        const client = new GitHubSearchClient('tok-123', undefined, requester);

        await client.searchCandidates('computeRolling checksum&x', 3);

        assert.strictEqual(requests.length, 1);
        assert.strictEqual(
            requests[0].url,
            'https://api.github.com/search/code?q=computeRolling%20checksum%26x&per_page=3'
        );
        assert.strictEqual(requests[0].headers.Accept, 'application/vnd.github+json');
        assert.strictEqual(requests[0].headers.Authorization, 'Bearer tok-123');
        assert.strictEqual(requests[0].headers['X-GitHub-Api-Version'], '2022-11-28');
        assert.ok(requests[0].headers['User-Agent'], 'GitHub rejects API requests without a User-Agent');
    });

    it('uses 5 results by default', async () => {
        const { requester, requests } = fakeRequester(
            (url) => (isSearch(url) ? ok({ items: [] }) : undefined)
        );
        await new GitHubSearchClient('t', undefined, requester).searchCandidates('query');
        assert.ok(requests[0].url.endsWith('&per_page=5'), requests[0].url);
    });

    it('reads the token from a provider on every call', async () => {
        let current = 'first';
        const { requester, requests } = fakeRequester(
            (url) => (isSearch(url) ? ok({ items: [] }) : undefined)
        );
        const client = new GitHubSearchClient(async () => current, undefined, requester);

        await client.searchCandidates('q');
        current = 'second';
        await client.searchCandidates('q');

        assert.strictEqual(requests[0].headers.Authorization, 'Bearer first');
        assert.strictEqual(requests[1].headers.Authorization, 'Bearer second');
    });

    it('fetches the raw content of every item at the commit given in item.url', async () => {
        const { requester, requests } = fakeRequester(
            (url) => (isSearch(url)
                ? ok({ items: [searchItem('octo/gpl-lib', 'src/core util.c', 'deadbeef'), searchItem('acme/mit-lib', 'index.js', 'cafe')] })
                : undefined),
            (url) => (url.includes('/repos/octo/gpl-lib/contents/') ? ok('int gpl_code(void) { return 1; }') : undefined),
            (url) => (url.includes('/repos/acme/mit-lib/contents/') ? ok('module.exports = 42;') : undefined)
        );
        const client = new GitHubSearchClient('tok', undefined, requester);

        const candidates = await client.searchCandidates('gpl_code');

        assert.deepStrictEqual(candidates, [
            {
                repository: 'octo/gpl-lib',
                url: 'https://github.com/octo/gpl-lib/blob/deadbeef/src/core util.c',
                path: 'src/core util.c',
                content: 'int gpl_code(void) { return 1; }'
            },
            {
                repository: 'acme/mit-lib',
                url: 'https://github.com/acme/mit-lib/blob/cafe/index.js',
                path: 'index.js',
                content: 'module.exports = 42;'
            }
        ]);

        const contentRequest = requests.find((r) => r.url.includes('/repos/octo/gpl-lib/contents/'));
        assert.ok(contentRequest);
        assert.strictEqual(
            contentRequest.url,
            'https://api.github.com/repos/octo/gpl-lib/contents/src/core%20util.c?ref=deadbeef'
        );
        assert.strictEqual(contentRequest.headers.Accept, 'application/vnd.github.raw');
        assert.strictEqual(contentRequest.headers.Authorization, 'Bearer tok');
    });

    it('omits ref when item.url has none', async () => {
        const item = { ...searchItem('octo/lib', 'a.js'), url: undefined };
        const { requester, requests } = fakeRequester(
            (url) => (isSearch(url) ? ok({ items: [item] }) : undefined),
            (url) => (isContents(url) ? ok('code') : undefined)
        );
        await new GitHubSearchClient('t', undefined, requester).searchCandidates('q');
        assert.strictEqual(requests[1].url, 'https://api.github.com/repos/octo/lib/contents/a.js');
    });

    it('skips items whose content cannot be fetched', async () => {
        const { requester } = fakeRequester(
            (url) => (isSearch(url) ? ok({ items: [searchItem('gone/repo', 'a.js'), searchItem('ok/repo', 'b.js')] }) : undefined),
            (url) => (url.includes('/repos/gone/repo/') ? status(404) : undefined),
            (url) => (url.includes('/repos/ok/repo/') ? ok('kept') : undefined)
        );
        const candidates = await new GitHubSearchClient('t', undefined, requester).searchCandidates('q');
        assert.deepStrictEqual(candidates.map((c) => c.repository), ['ok/repo']);
    });

    it('returns [] only when GitHub really found nothing', async () => {
        const { requester } = fakeRequester((url) => (isSearch(url) ? ok({ total_count: 0, items: [] }) : undefined));
        assert.deepStrictEqual(await new GitHubSearchClient('t', undefined, requester).searchCandidates('q'), []);
    });

    for (const code of [403, 429]) {
        it(`throws a RateLimitError carrying the headers on HTTP ${code} from the search`, async () => {
            const headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' };
            const { requester } = fakeRequester((url) => (isSearch(url) ? status(code, headers) : undefined));
            const client = new GitHubSearchClient('t', undefined, requester);

            await assert.rejects(client.searchCandidates('q'), (error: unknown) => {
                assert.ok(error instanceof RateLimitError, `got ${String(error)}`);
                assert.strictEqual(error.status, code);
                assert.deepStrictEqual(error.headers, headers);
                return true;
            });
        });
    }

    it('throws a RateLimitError when a content download is rate limited (never a partial "no match")', async () => {
        const { requester } = fakeRequester(
            (url) => (isSearch(url) ? ok({ items: [searchItem('a/b', 'c.js')] }) : undefined),
            (url) => (isContents(url) ? status(403, { 'x-ratelimit-remaining': '0' }) : undefined)
        );
        await assert.rejects(new GitHubSearchClient('t', undefined, requester).searchCandidates('q'), RateLimitError);
    });

    it('throws a NetworkError when GitHub cannot be reached', async () => {
        const { requester } = fakeRequester(() => new Error('getaddrinfo ENOTFOUND api.github.com'));
        await assert.rejects(new GitHubSearchClient('t', undefined, requester).searchCandidates('q'), NetworkError);
    });

    it('throws a NetworkError when a content download fails at network level', async () => {
        const { requester } = fakeRequester(
            (url) => (isSearch(url) ? ok({ items: [searchItem('a/b', 'c.js')] }) : undefined),
            (url) => (isContents(url) ? new Error('socket hang up') : undefined)
        );
        await assert.rejects(new GitHubSearchClient('t', undefined, requester).searchCandidates('q'), NetworkError);
    });

    it('throws an AuthenticationError on HTTP 401 and when there is no token', async () => {
        const { requester } = fakeRequester((url) => (isSearch(url) ? status(401) : undefined));
        await assert.rejects(new GitHubSearchClient('t', undefined, requester).searchCandidates('q'), AuthenticationError);

        const signedOut = fakeRequester();
        await assert.rejects(
            new GitHubSearchClient(async () => undefined, undefined, signedOut.requester).searchCandidates('q'),
            AuthenticationError
        );
        assert.strictEqual(signedOut.requests.length, 0, 'no request may be sent without a token');
    });

    it('throws a GitHubApiError on other non-2xx answers and on a malformed body', async () => {
        const failing = fakeRequester((url) => (isSearch(url) ? status(503) : undefined));
        await assert.rejects(new GitHubSearchClient('t', undefined, failing.requester).searchCandidates('q'), GitHubApiError);

        const garbage = fakeRequester((url) => (isSearch(url) ? ok('<html>not json</html>') : undefined));
        await assert.rejects(new GitHubSearchClient('t', undefined, garbage.requester).searchCandidates('q'), GitHubApiError);
    });
});

describe('HU-07 / HU-08: GitHubSearchClient.fetchRepositoryLicense', () => {
    const isLicense = (url: string) => /\/repos\/[^/]+\/[^/]+\/license$/.test(url);

    it('reads /repos/{full_name}/license and parses it with the LicenseDetector', async () => {
        const { requester, requests } = fakeRequester(
            (url) => (isLicense(url) ? ok({ license: { key: 'gpl-3.0', name: 'GNU General Public License v3.0', spdx_id: 'GPL-3.0' } }) : undefined)
        );
        const client = new GitHubSearchClient('tok', undefined, requester);

        const license = await client.fetchRepositoryLicense('octo/gpl-lib');

        assert.strictEqual(license.spdxId, 'GPL-3.0');
        assert.strictEqual(requests[0].url, 'https://api.github.com/repos/octo/gpl-lib/license');
        assert.strictEqual(requests[0].headers.Accept, 'application/vnd.github+json');
        assert.strictEqual(requests[0].headers.Authorization, 'Bearer tok');
        assert.strictEqual(requests[0].headers['X-GitHub-Api-Version'], '2022-11-28');
    });

    it('returns NO_LICENSE, shown as "No license", when the repository has no license (404)', async () => {
        const { requester } = fakeRequester();
        const license = await new GitHubSearchClient('t', undefined, requester).fetchRepositoryLicense('someone/unlicensed');
        assert.deepStrictEqual(license, { spdxId: NO_LICENSE, name: NO_LICENSE_LABEL });
    });

    // Review #82 A5: a license GitHub could not identify is not "no license" (was NO_LICENSE).
    it('returns UNKNOWN, shown as "Unknown", for a license GitHub could not identify (NOASSERTION)', async () => {
        const { requester } = fakeRequester(
            (url) => (isLicense(url) ? ok({ license: { key: 'other', name: 'Other', spdx_id: 'NOASSERTION' } }) : undefined)
        );
        const license = await new GitHubSearchClient('t', undefined, requester).fetchRepositoryLicense('a/b');
        assert.deepStrictEqual(license, { spdxId: UNKNOWN_LICENSE, name: UNKNOWN_LICENSE_LABEL });
    });

    it('returns UNKNOWN when the license is present but has no SPDX id', async () => {
        const { requester } = fakeRequester(
            (url) => (isLicense(url) ? ok({ license: { key: 'other', name: 'Other', spdx_id: null } }) : undefined)
        );
        const license = await new GitHubSearchClient('t', undefined, requester).fetchRepositoryLicense('a/b');
        assert.deepStrictEqual(license, { spdxId: UNKNOWN_LICENSE, name: UNKNOWN_LICENSE_LABEL });
    });

    it('returns NO_LICENSE only when GitHub says there is none (license: null)', async () => {
        const { requester } = fakeRequester((url) => (isLicense(url) ? ok({ license: null }) : undefined));
        const license = await new GitHubSearchClient('t', undefined, requester).fetchRepositoryLicense('a/b');
        assert.deepStrictEqual(license, { spdxId: NO_LICENSE, name: NO_LICENSE_LABEL });
    });

    it('caches the license per repository for the session', async () => {
        const { requester, requests } = fakeRequester(
            (url) => (isLicense(url) ? ok({ license: { spdx_id: 'MIT' } }) : undefined)
        );
        const client = new GitHubSearchClient('t', undefined, requester);

        await client.fetchRepositoryLicense('acme/lib');
        await client.fetchRepositoryLicense('acme/lib');
        await client.fetchRepositoryLicense('ACME/Lib');
        await client.fetchRepositoryLicense('acme/other');

        assert.strictEqual(requests.length, 2);
    });

    it('does not cache failures and reports them as errors', async () => {
        let fail = true;
        const { requester, requests } = fakeRequester(
            (url) => (isLicense(url) ? (fail ? status(429, { 'retry-after': '30' }) : ok({ license: { spdx_id: 'MIT' } })) : undefined)
        );
        const client = new GitHubSearchClient('t', undefined, requester);

        await assert.rejects(client.fetchRepositoryLicense('acme/lib'), RateLimitError);
        fail = false;
        assert.strictEqual((await client.fetchRepositoryLicense('acme/lib')).spdxId, 'MIT');
        assert.strictEqual(requests.length, 2);
    });

    it('throws a NetworkError when GitHub cannot be reached', async () => {
        const { requester } = fakeRequester(() => new Error('ECONNREFUSED'));
        await assert.rejects(new GitHubSearchClient('t', undefined, requester).fetchRepositoryLicense('a/b'), NetworkError);
    });
});

describe('GitHubSearchClient.fetchRepositoryInfo: license, fork flag and stars from /repos/{owner}/{repo} (acceptance bug 5)', () => {
    const isRepo = (url: string) => /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+$/.test(url);
    const repo = (license: unknown, fork = false, stars = 0) => ok({ full_name: 'x/y', fork, stargazers_count: stars, license });

    it('reads GET /repos/{full_name} with the GitHub headers and returns license, fork and stargazers_count', async () => {
        const { requester, requests } = fakeRequester(
            (url) => (isRepo(url) ? repo({ key: 'mit', name: 'MIT License', spdx_id: 'MIT' }, false, 65000) : undefined)
        );

        const info = await new GitHubSearchClient('tok', undefined, requester).fetchRepositoryInfo('expressjs/express');

        assert.strictEqual(info.license.spdxId, 'MIT');
        assert.strictEqual(info.fork, false);
        assert.strictEqual(info.stargazersCount, 65000);
        assert.strictEqual(requests.length, 1);
        assert.strictEqual(requests[0].url, 'https://api.github.com/repos/expressjs/express');
        assert.strictEqual(requests[0].headers.Authorization, 'Bearer tok');
        assert.strictEqual(requests[0].headers['X-GitHub-Api-Version'], '2022-11-28');
    });

    it('reports a fork as a fork', async () => {
        const { requester } = fakeRequester((url) => (isRepo(url) ? repo({ spdx_id: 'GPL-3.0' }, true, 90000) : undefined));
        const info = await new GitHubSearchClient('t', undefined, requester).fetchRepositoryInfo('someone/express');
        assert.strictEqual(info.fork, true);
        assert.strictEqual(info.stargazersCount, 90000);
        assert.strictEqual(info.license.spdxId, 'GPL-3.0');
    });

    it('keeps the NOASSERTION (Unknown) and null license (No license) handling', async () => {
        const noAssertion = fakeRequester((url) => (isRepo(url) ? repo({ key: 'other', name: 'Other', spdx_id: 'NOASSERTION' }) : undefined));
        const none = fakeRequester((url) => (isRepo(url) ? repo(null) : undefined));

        const unknown = await new GitHubSearchClient('t', undefined, noAssertion.requester).fetchRepositoryInfo('a/b');
        const unlicensed = await new GitHubSearchClient('t', undefined, none.requester).fetchRepositoryInfo('a/b');

        assert.deepStrictEqual(unknown.license, { spdxId: UNKNOWN_LICENSE, name: UNKNOWN_LICENSE_LABEL });
        assert.deepStrictEqual(unlicensed.license, { spdxId: NO_LICENSE, name: NO_LICENSE_LABEL });
    });

    it('caches the metadata per repository for the session (case-insensitive)', async () => {
        const { requester, requests } = fakeRequester((url) => (isRepo(url) ? repo({ spdx_id: 'MIT' }) : undefined));
        const client = new GitHubSearchClient('t', undefined, requester);

        await client.fetchRepositoryInfo('acme/lib');
        await client.fetchRepositoryInfo('ACME/Lib');
        await client.fetchRepositoryInfo('acme/other');

        assert.strictEqual(requests.length, 2);
    });

    it('does not cache failures and reports them as errors', async () => {
        let fail = true;
        const { requester, requests } = fakeRequester(
            (url) => (isRepo(url) ? (fail ? status(502) : repo({ spdx_id: 'MIT' })) : undefined)
        );
        const client = new GitHubSearchClient('t', undefined, requester);

        await assert.rejects(client.fetchRepositoryInfo('acme/lib'), GitHubApiError);
        fail = false;
        assert.strictEqual((await client.fetchRepositoryInfo('acme/lib')).license.spdxId, 'MIT');
        assert.strictEqual(requests.length, 2);
    });
});

describe('GitHubSearchClient: a 403 is a rate limit only when GitHub says so (review #82 A4)', () => {
    const forbidden = (headers: Record<string, string>, message = 'Resource not accessible'): HttpResponse => ({
        status: 403,
        headers,
        body: JSON.stringify({ message })
    });

    it("skips one file refused with 403 while the quota is left (x-ratelimit-remaining: 4990) and keeps the others", async () => {
        const { requester } = fakeRequester(
            (url) => (isSearch(url) ? ok({ items: [searchItem('private/mirror', 'a.c'), searchItem('gnu/checksum', 'b.c')] }) : undefined),
            (url) => (url.includes('/repos/private/mirror/') ? forbidden({ 'x-ratelimit-remaining': '4990' }) : undefined),
            (url) => (url.includes('/repos/gnu/checksum/') ? ok('the GPL file') : undefined)
        );

        const candidates = await new GitHubSearchClient('t', undefined, requester).searchCandidates('q');

        assert.deepStrictEqual(candidates.map((c) => c.repository), ['gnu/checksum']);
    });

    it('still throws a RateLimitError for a file refused by the primary rate limit (remaining 0)', async () => {
        const { requester } = fakeRequester(
            (url) => (isSearch(url) ? ok({ items: [searchItem('a/b', 'c.js')] }) : undefined),
            (url) => (isContents(url) ? forbidden({ 'x-ratelimit-remaining': '0' }) : undefined)
        );
        await assert.rejects(new GitHubSearchClient('t', undefined, requester).searchCandidates('q'), RateLimitError);
    });

    it('throws a RateLimitError for a secondary rate limit (message or retry-after), even with quota left', async () => {
        const secondary = fakeRequester((url) =>
            isSearch(url)
                ? forbidden({ 'x-ratelimit-remaining': '25' }, 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.')
                : undefined
        );
        await assert.rejects(new GitHubSearchClient('t', undefined, secondary.requester).searchCandidates('q'), RateLimitError);

        const retryAfter = fakeRequester((url) => (isSearch(url) ? forbidden({ 'retry-after': '60' }) : undefined));
        await assert.rejects(new GitHubSearchClient('t', undefined, retryAfter.requester).searchCandidates('q'), RateLimitError);
    });

    it('reports any other 403 on the search as a GitHub error, not as a rate limit', async () => {
        const { requester } = fakeRequester((url) => (isSearch(url) ? forbidden({ 'x-ratelimit-remaining': '4990' }) : undefined));

        await assert.rejects(new GitHubSearchClient('t', undefined, requester).searchCandidates('q'), (error: unknown) => {
            assert.ok(error instanceof GitHubApiError, `got ${String(error)}`);
            assert.ok(!(error instanceof RateLimitError));
            assert.strictEqual(error.status, 403);
            return true;
        });
    });
});
