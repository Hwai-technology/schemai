import type { HttpRequester } from '../network/httpRequester';
import { LicenseInfo, SourceMatch } from '../types';
import { QueryBuilder } from './queryBuilder';
import type { SearchCandidateContent } from './similarity';

export type HttpFetcher = (
    url: string,
    options?: { headers?: Record<string, string> }
) => Promise<any>;

/** Returns the current GitHub token, or undefined when the user is signed out. */
export type TokenProvider = () => Promise<string | undefined>;

export class GitHubSearchClient {
    constructor(
        private readonly token: string | TokenProvider,
        private readonly fetcher?: HttpFetcher,
        private readonly requester?: HttpRequester
    ) {}

    public static buildSearchUrl(query: string): string {
        return `https://api.github.com/search/code?q=${encodeURIComponent(query)}`;
    }

    public async searchCode(codeSnippet: string): Promise<SourceMatch[]> {
        const query = QueryBuilder.buildRepresentativeQuery(codeSnippet);
        if (!query || !this.fetcher) {
            return [];
        }

        const url = GitHubSearchClient.buildSearchUrl(query);
        const response = await this.fetcher(url, {
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${this.token as string}`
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

    public async searchCandidates(_query: string, _maxResults = 5): Promise<SearchCandidateContent[]> {
        void this.requester;
        throw new Error('Not implemented');
    }

    public async fetchRepositoryLicense(_fullName: string): Promise<LicenseInfo> {
        throw new Error('Not implemented');
    }
}
