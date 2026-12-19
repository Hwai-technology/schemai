import { SourceMatch } from '../types';

export interface SearchCandidateContent {
    readonly repository: string;
    readonly url: string;
    readonly path: string;
    readonly content: string;
}

export type CandidateSearchFetcher = (
    optimizedQuery: string
) => Promise<readonly SearchCandidateContent[]>;

/** Identifiers of 3+ characters: what the similarity measures compare. */
const TOKEN_PATTERN = /[A-Za-z_][A-Za-z0-9_]{2,}/g;
/** Number of consecutive tokens compared by {@link SimilarityCalculator.containment}. */
const SHINGLE_SIZE = 3;

export class SimilarityCalculator {
    public static tokenize(code: string): Set<string> {
        const withoutComments = code
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '');

        const matches = withoutComments.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? [];
        return new Set<string>(matches);
    }

    public static calculate(tokensSnippet: Set<string>, tokensSource: Set<string>): number {
        if (tokensSnippet.size === 0 || tokensSource.size === 0) {
            return 0;
        }

        let intersectionCount = 0;
        for (const token of tokensSnippet) {
            if (tokensSource.has(token)) {
                intersectionCount++;
            }
        }

        const unionCount = new Set([...tokensSnippet, ...tokensSource]).size;
        return unionCount > 0 ? intersectionCount / unionCount : 0;
    }

    public static calculateSimilarity(fragmentA: string, fragmentB: string): number {
        return this.calculate(this.tokenize(fragmentA), this.tokenize(fragmentB));
    }

    /**
     * Share of the fragment found, in the same order, in the source: the
     * proportion of the fragment's 3-token sequences (shingles) that also occur
     * in the source. Unlike the symmetric Jaccard index of calculateSimilarity,
     * it does not drop when the source is a whole file around the copied lines:
     * a verbatim copy scores 1, and the same words merely scattered over a file
     * score low. Fragments shorter than one shingle fall back to plain tokens.
     */
    public static containment(fragment: string, source: string): number {
        const fragmentTokens = this.tokenSequence(fragment);
        if (fragmentTokens.length === 0) {
            return 0;
        }
        const sourceTokens = this.tokenSequence(source);

        const fragmentUnits = fragmentTokens.length < SHINGLE_SIZE
            ? new Set(fragmentTokens)
            : this.shingles(fragmentTokens);
        const sourceUnits = fragmentTokens.length < SHINGLE_SIZE
            ? new Set(sourceTokens)
            : this.shingles(sourceTokens);

        let found = 0;
        for (const unit of fragmentUnits) {
            if (sourceUnits.has(unit)) {
                found++;
            }
        }
        return found / fragmentUnits.size;
    }

    private static tokenSequence(code: string): string[] {
        return this.stripComments(code).match(TOKEN_PATTERN) ?? [];
    }

    private static shingles(tokens: readonly string[]): Set<string> {
        const result = new Set<string>();
        for (let i = 0; i + SHINGLE_SIZE <= tokens.length; i++) {
            result.add(tokens.slice(i, i + SHINGLE_SIZE).join(' '));
        }
        return result;
    }

    private static stripComments(code: string): string {
        return code
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '');
    }

    public static buildOptimizedQuery(fragment: string): string {
        const tokens = Array.from(this.tokenize(fragment));
        const substantialTokens = tokens
            .filter(token => token.length >= 6)
            .sort((a, b) => b.length - a.length)
            .slice(0, 5);

        return substantialTokens.join(' ');
    }

    public static sortBySimilarity(matches: readonly SourceMatch[]): SourceMatch[] {
        return [...matches].sort((a, b) => b.similarity - a.similarity);
    }

    public static async searchAndSortBySimilarity(
        fragment: string,
        fetcher: CandidateSearchFetcher
    ): Promise<SourceMatch[]> {
        const optimizedQuery = this.buildOptimizedQuery(fragment);
        if (!optimizedQuery) {
            return [];
        }

        const candidates = await fetcher(optimizedQuery);

        // Candidates are whole files: score how much of the fragment each one contains.
        const scoredMatches: SourceMatch[] = candidates.map(candidate => ({
            repository: candidate.repository,
            url: candidate.url,
            path: candidate.path,
            similarity: this.containment(fragment, candidate.content)
        }));

        return this.sortBySimilarity(scoredMatches);
    }
}
