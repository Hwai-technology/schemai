import 'mocha';
import * as assert from 'assert';
import {
  AnalysisPipeline,
  AnalysisPipelineDeps,
  assessLicense,
  CandidateSearch,
  MAX_METADATA_CANDIDATES
} from '../../core/analysisPipeline';
import type { ProjectPolicy } from '../../config/configManager';
import { DEFAULT_ALLOWED_LICENSES, DEFAULT_RESTRICTED_LICENSES } from '../../config/configManager';
import { NO_LICENSE_LABEL, UNKNOWN_LICENSE_LABEL } from '../../licenses/licenseDetector';
import { AuthenticationError, GitHubApiError, NetworkError, RateLimitError } from '../../network/errors';
import { RateLimitHandler } from '../../network/rateLimitHandler';
import type { SearchCandidateContent } from '../../search/similarity';
import { LicenseInfo, NO_LICENSE, RepositoryInfo, UNKNOWN_LICENSE } from '../../types';

const LEGAL_NOTICE_FRAGMENT = 'does not replace legal advice';

/** Ten lines of code with long identifiers, as a user would paste it. */
const FRAGMENT_LINES = [
  'export function computeRollingChecksum(payloadBuffer: Uint8Array, windowSize: number): number {',
  '  let accumulator = 0;',
  '  for (let index = 0; index < payloadBuffer.length; index++) {',
  '    accumulator = (accumulator * 31 + payloadBuffer[index]) % 65535;',
  '  }',
  '  const normalisedChecksum = finaliseChecksumValue(accumulator, windowSize);',
  '  reportChecksumTelemetry(normalisedChecksum, payloadBuffer.length);',
  '  validateChecksumRange(normalisedChecksum);',
  '  return normalisedChecksum ^ windowSize;',
  '}'
];
const FRAGMENT = FRAGMENT_LINES.join('\n');

const GPL_HEADER_FRAGMENT = [
  '/*',
  ' * This program is free software: you can redistribute it and/or modify',
  ' * it under the terms of the GNU General Public License as published by',
  ' * the Free Software Foundation, either version 3 of the License, or',
  ' * (at your option) any later version.',
  ' * This program is distributed WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY',
  ' * or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.',
  ' */',
  'int main(void) { return 0; }'
].join('\n');

/** A whole source file that contains the fragment verbatim among other code. */
const fileContaining = (fragment: string): string =>
  [
    '#include <stdint.h>',
    ...Array.from({ length: 20 }, (_, i) => `static int helperRoutine${i}(int value${i}) { return value${i} * ${i}; }`),
    fragment,
    ...Array.from({ length: 20 }, (_, i) => `static int trailingRoutine${i}(void) { return ${i}; }`)
  ].join('\n');

const candidate = (repository: string, content: string, path = 'src/checksum.ts'): SearchCandidateContent => ({
  repository,
  url: `https://github.com/${repository}/blob/abc123/${path}`,
  path,
  content
});

/** Fork flag and stars of a repository, or the error its metadata lookup fails with. */
interface FakeRepository {
  fork?: boolean;
  stars?: number;
  error?: Error;
  /** The /license fallback of this repository fails with it. */
  licenseError?: Error;
}

class FakeSearch implements CandidateSearch {
  public readonly searchQueries: string[] = [];
  /** GET /repos/{owner}/{repo}: license, fork flag and stars. */
  public readonly repositoryRequests: string[] = [];
  /** GET /repos/{owner}/{repo}/license: only when the metadata of a repository could not be read. */
  public readonly licenseRequests: string[] = [];
  public searchError?: Error;
  /** Every repository lookup (metadata and license) fails with it. */
  public licenseError?: Error;

  public constructor(
    public candidates: SearchCandidateContent[] = [],
    public licenses: Record<string, LicenseInfo> = {},
    public repositories: Record<string, FakeRepository> = {}
  ) {}

  public async searchCandidates(query: string): Promise<readonly SearchCandidateContent[]> {
    this.searchQueries.push(query);
    if (this.searchError) {
      throw this.searchError;
    }
    return this.candidates;
  }

  public async fetchRepositoryInfo(fullName: string): Promise<RepositoryInfo> {
    this.repositoryRequests.push(fullName);
    const repository = this.repositories[fullName] ?? {};
    if (this.licenseError ?? repository.error) {
      throw this.licenseError ?? repository.error;
    }
    return {
      license: this.licenseOf(fullName),
      fork: repository.fork ?? false,
      stargazersCount: repository.stars ?? 0
    };
  }

  public async fetchRepositoryLicense(fullName: string): Promise<LicenseInfo> {
    this.licenseRequests.push(fullName);
    const error = this.licenseError ?? this.repositories[fullName]?.licenseError;
    if (error) {
      throw error;
    }
    return this.licenseOf(fullName);
  }

  public get networkCalls(): number {
    return this.searchQueries.length + this.repositoryRequests.length + this.licenseRequests.length;
  }

  private licenseOf(fullName: string): LicenseInfo {
    return this.licenses[fullName] ?? { spdxId: NO_LICENSE, name: NO_LICENSE_LABEL };
  }
}

const MIT_POLICY: ProjectPolicy = {
  projectLicense: 'MIT',
  allowedLicenses: [...DEFAULT_ALLOWED_LICENSES],
  restrictedLicenses: [...DEFAULT_RESTRICTED_LICENSES]
};

interface Setup {
  pipeline: AnalysisPipeline;
  search: FakeSearch;
  deps: AnalysisPipelineDeps & { tokenRequests: number };
  settings: { threshold: number; minLines: number; token: string | undefined; policy: ProjectPolicy };
}

const setup = (search = new FakeSearch(), overrides: Partial<Setup['settings']> = {}): Setup => {
  const settings = { threshold: 0.8, minLines: 3, token: 'gho_token' as string | undefined, policy: MIT_POLICY, ...overrides };
  const deps = {
    tokenRequests: 0,
    search,
    getPolicy: () => settings.policy,
    getThreshold: () => settings.threshold,
    getMinLines: () => settings.minLines,
    getToken: async () => {
      deps.tokenRequests++;
      return settings.token;
    },
    rateLimit: new RateLimitHandler(),
    now: () => new Date('2026-12-19T10:00:00Z')
  };
  return { pipeline: new AnalysisPipeline(deps), search, deps, settings };
};

describe('AnalysisPipeline (HU-07: search -> similarity -> repo license -> risk)', () => {
  describe('before any network call', () => {
    it('reports an embedded license header without searching GitHub (today\'s behaviour)', async () => {
      const { pipeline, search } = setup(new FakeSearch(), { token: undefined });

      const outcome = await pipeline.analyze(GPL_HEADER_FRAGMENT, 'c');

      assert.strictEqual(outcome.status, 'ok');
      assert.strictEqual(outcome.findings.length, 1);
      const [finding] = outcome.findings;
      assert.strictEqual(finding.severity, 'high');
      assert.strictEqual(finding.license, 'GPL-3.0');
      assert.strictEqual(finding.sourceRepo, 'GNU GPL-3.0 Licensed Code');
      assert.strictEqual(finding.sourceUrl, 'https://www.gnu.org/licenses/gpl-3.0.html');
      assert.strictEqual(finding.similarity, 0.99);
      assert.ok(finding.reason.includes(LEGAL_NOTICE_FRAGMENT));
      assert.strictEqual(search.networkCalls, 0, 'the header shortcut must not call GitHub');
    });

    it('returns too-short for fewer non-empty lines than getMinLines(), without any call', async () => {
      const { pipeline, search, deps } = setup();

      const outcome = await pipeline.analyze('\n  const shortSnippetValue = computeSomething();\n\n   \nreturn shortSnippetValue;\n', 'typescript');

      assert.deepStrictEqual(outcome, { status: 'too-short', findings: [] });
      assert.strictEqual(search.networkCalls, 0);
      assert.strictEqual(deps.tokenRequests, 0);
    });

    it('reads the minimum number of lines on every analysis', async () => {
      const { pipeline, settings } = setup(new FakeSearch([]));
      const fourLines = FRAGMENT_LINES.slice(0, 4).join('\n');

      settings.minLines = 5;
      assert.strictEqual((await pipeline.analyze(fourLines, 'ts')).status, 'too-short');
      settings.minLines = 4;
      assert.strictEqual((await pipeline.analyze(fourLines, 'ts')).status, 'ok');
    });

    it('returns not-signed-in when there is no GitHub token, without searching', async () => {
      const { pipeline, search } = setup(new FakeSearch([candidate('gnu/checksum', FRAGMENT)]), { token: undefined });

      const outcome = await pipeline.analyze(FRAGMENT, 'typescript');

      assert.deepStrictEqual(outcome, { status: 'not-signed-in', findings: [] });
      assert.strictEqual(search.networkCalls, 0);
    });
  });

  describe('GitHub search', () => {
    it('reports a GPL match above the threshold in an MIT project as high, with repo, url and similarity', async () => {
      const search = new FakeSearch(
        [candidate('gnu/checksum-tools', fileContaining(FRAGMENT))],
        { 'gnu/checksum-tools': { spdxId: 'GPL-3.0', name: 'GPL-3.0' } }
      );
      const { pipeline } = setup(search);

      const outcome = await pipeline.analyze(FRAGMENT, 'typescript');

      assert.strictEqual(outcome.status, 'ok');
      assert.deepStrictEqual(search.repositoryRequests, ['gnu/checksum-tools']);
      assert.strictEqual(outcome.findings.length, 1);
      const [finding] = outcome.findings;
      assert.strictEqual(finding.severity, 'high');
      assert.strictEqual(finding.license, 'GPL-3.0');
      assert.strictEqual(finding.sourceRepo, 'gnu/checksum-tools');
      assert.strictEqual(finding.sourceUrl, 'https://github.com/gnu/checksum-tools/blob/abc123/src/checksum.ts');
      assert.strictEqual(finding.similarity, 1);
      assert.ok(finding.reason.includes('GPL-3.0'), finding.reason);
      assert.ok(finding.reason.includes(LEGAL_NOTICE_FRAGMENT), finding.reason);
    });

    it('sends one non-empty query built from the fragment', async () => {
      const search = new FakeSearch([]);
      await setup(search).pipeline.analyze(FRAGMENT, 'typescript');
      assert.strictEqual(search.searchQueries.length, 1);
      assert.ok(search.searchQueries[0].includes('computeRollingChecksum'), search.searchQueries[0]);
    });

    it('reports an MIT match in an MIT project as low', async () => {
      const search = new FakeSearch([candidate('acme/mit-checksum', FRAGMENT)], { 'acme/mit-checksum': { spdxId: 'MIT' } });

      const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'typescript');

      assert.strictEqual(outcome.status, 'ok');
      assert.strictEqual(outcome.findings.length, 1);
      assert.strictEqual(outcome.findings[0].severity, 'low');
      assert.strictEqual(outcome.findings[0].license, 'MIT');
    });

    it('ignores matches below the similarity threshold (and does not fetch their license)', async () => {
      const halfCopied = FRAGMENT_LINES.slice(0, 4).join('\n');
      const search = new FakeSearch([candidate('gnu/partial', halfCopied)], { 'gnu/partial': { spdxId: 'GPL-3.0' } });

      const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'typescript');

      assert.deepStrictEqual(outcome, { status: 'ok', findings: [] });
      assert.deepStrictEqual(search.repositoryRequests, []);
      assert.deepStrictEqual(search.licenseRequests, []);
    });

    it('reads the threshold on every analysis', async () => {
      const halfCopied = FRAGMENT_LINES.slice(0, 6).join('\n');
      const search = new FakeSearch([candidate('gnu/partial', halfCopied)], { 'gnu/partial': { spdxId: 'GPL-3.0' } });
      const { pipeline, settings } = setup(search);

      assert.strictEqual((await pipeline.analyze(FRAGMENT, 'ts')).findings.length, 0);
      settings.threshold = 0.3;
      assert.strictEqual((await pipeline.analyze(FRAGMENT, 'ts')).findings.length, 1);
    });

    it('uses the restricted licenses of the user policy, read on every analysis', async () => {
      const search = new FakeSearch([candidate('mozilla/checksum', FRAGMENT)], { 'mozilla/checksum': { spdxId: 'MPL-2.0' } });
      const { pipeline, settings } = setup(search);

      const byDefault = await pipeline.analyze(FRAGMENT, 'ts');
      assert.strictEqual(byDefault.findings[0].severity, 'medium', 'MPL-2.0 needs a manual review by default');

      settings.policy = { ...MIT_POLICY, restrictedLicenses: [...MIT_POLICY.restrictedLicenses, 'MPL-2.0'] };
      const restricted = await pipeline.analyze(FRAGMENT, 'ts');
      assert.strictEqual(restricted.findings[0].severity, 'high', 'a license the user restricted is always high');
      assert.ok(restricted.findings[0].reason.includes('restricted'), restricted.findings[0].reason);
    });

    it('lets a user restriction win even over a license allowed by default', async () => {
      const search = new FakeSearch([candidate('apache/checksum', FRAGMENT)], { 'apache/checksum': { spdxId: 'Apache-2.0' } });
      const policy = { ...MIT_POLICY, restrictedLicenses: ['Apache-2.0'] };

      const outcome = await setup(search, { policy }).pipeline.analyze(FRAGMENT, 'ts');

      assert.strictEqual(outcome.findings[0].severity, 'high');
    });

    it('reports a repository without a license as medium, shown as "No license"', async () => {
      const search = new FakeSearch([candidate('someone/unlicensed', FRAGMENT)], {
        'someone/unlicensed': { spdxId: NO_LICENSE, name: NO_LICENSE_LABEL }
      });

      const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

      assert.strictEqual(outcome.findings.length, 1);
      const [finding] = outcome.findings;
      assert.strictEqual(finding.severity, 'medium');
      assert.strictEqual(finding.license, 'No license');
      assert.ok(/no license/i.test(finding.reason), finding.reason);
      assert.ok(!finding.reason.includes('sin licencia'));
      assert.ok(finding.reason.includes(LEGAL_NOTICE_FRAGMENT), finding.reason);
    });

    it(`makes 1 search call and reads the metadata of at most ${MAX_METADATA_CANDIDATES} matches, the most similar ones`, async () => {
      const partial = (lines: number) => FRAGMENT_LINES.slice(0, lines).join('\n');
      const search = new FakeSearch(
        [
          candidate('r/seven', partial(7)),
          candidate('r/full', FRAGMENT),
          candidate('r/nine', partial(9)),
          candidate('r/eight', partial(8)),
          candidate('r/six', partial(6)),
          candidate('r/five', partial(5)),
          candidate('r/two', partial(2))
        ],
        {
          'r/full': { spdxId: 'GPL-3.0' },
          'r/nine': { spdxId: 'MIT' },
          'r/eight': { spdxId: 'AGPL-3.0' },
          'r/seven': { spdxId: 'GPL-2.0' },
          'r/six': { spdxId: 'GPL-2.0' },
          'r/five': { spdxId: 'GPL-2.0' }
        }
      );

      const outcome = await setup(search, { threshold: 0.3 }).pipeline.analyze(FRAGMENT, 'ts');

      assert.strictEqual(search.searchQueries.length, 1);
      assert.strictEqual(search.repositoryRequests.length, MAX_METADATA_CANDIDATES);
      assert.deepStrictEqual(
        [...search.repositoryRequests].sort(),
        ['r/eight', 'r/full', 'r/nine', 'r/seven', 'r/six'],
        'the 5 most similar matches above the threshold; r/two is below it and r/five is 6th'
      );
      assert.deepStrictEqual(search.licenseRequests, [], 'the license comes with the repository metadata');
      assert.deepStrictEqual(outcome.findings.map((f) => f.sourceRepo), ['r/full'], 'same stars: the most similar wins');
    });

    it('reads the metadata of a repository only once when several of its files match', async () => {
      const search = new FakeSearch(
        [candidate('gnu/tools', FRAGMENT, 'a.ts'), candidate('gnu/tools', FRAGMENT, 'b.ts'), candidate('acme/lib', FRAGMENT)],
        { 'gnu/tools': { spdxId: 'GPL-3.0' }, 'acme/lib': { spdxId: 'MIT' } }
      );

      await setup(search).pipeline.analyze(FRAGMENT, 'ts');

      assert.deepStrictEqual([...search.repositoryRequests].sort(), ['acme/lib', 'gnu/tools']);
    });

    it('returns ok with no findings when GitHub found nothing', async () => {
      const outcome = await setup(new FakeSearch([])).pipeline.analyze(FRAGMENT, 'ts');
      assert.deepStrictEqual(outcome, { status: 'ok', findings: [] });
    });
  });

  describe('when GitHub could not be asked (never reported as "no matches")', () => {
    it('returns rate-limited with the reset time from the rate limit headers', async () => {
      const search = new FakeSearch();
      search.searchError = new RateLimitError(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1798000000' });

      const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

      assert.strictEqual(outcome.status, 'rate-limited');
      assert.deepStrictEqual(outcome.findings, []);
      assert.strictEqual(outcome.retryAt?.getTime(), 1798000000 * 1000);
    });

    it('returns rate-limited with the time given by Retry-After (secondary rate limit)', async () => {
      const search = new FakeSearch();
      search.searchError = new RateLimitError(429, { 'retry-after': '60' });

      const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

      assert.strictEqual(outcome.status, 'rate-limited');
      assert.strictEqual(outcome.retryAt?.toISOString(), '2026-12-19T10:01:00.000Z');
    });

    it('returns rate-limited when the license lookup is rate limited', async () => {
      const search = new FakeSearch([candidate('gnu/checksum', FRAGMENT)]);
      search.licenseError = new RateLimitError(429, {});

      const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

      assert.strictEqual(outcome.status, 'rate-limited');
      assert.deepStrictEqual(outcome.findings, []);
      assert.strictEqual(outcome.retryAt, undefined);
    });

    it('returns offline on a network error, from the search or the license lookup', async () => {
      const failingSearch = new FakeSearch();
      failingSearch.searchError = new NetworkError('getaddrinfo ENOTFOUND api.github.com');
      assert.deepStrictEqual(await setup(failingSearch).pipeline.analyze(FRAGMENT, 'ts'), { status: 'offline', findings: [] });

      const failingLicense = new FakeSearch([candidate('gnu/checksum', FRAGMENT)]);
      failingLicense.licenseError = new NetworkError('socket hang up');
      assert.deepStrictEqual(await setup(failingLicense).pipeline.analyze(FRAGMENT, 'ts'), { status: 'offline', findings: [] });
    });

    it('returns offline when GitHub answers with a server error', async () => {
      const search = new FakeSearch();
      search.searchError = new GitHubApiError(502);
      assert.strictEqual((await setup(search).pipeline.analyze(FRAGMENT, 'ts')).status, 'offline');
    });

    it('returns not-signed-in when GitHub rejects the token', async () => {
      const search = new FakeSearch();
      search.searchError = new AuthenticationError();
      assert.deepStrictEqual(await setup(search).pipeline.analyze(FRAGMENT, 'ts'), { status: 'not-signed-in', findings: [] });
    });

    it('does not hide programming errors', async () => {
      const search = new FakeSearch();
      search.searchError = new TypeError('boom');
      await assert.rejects(setup(search).pipeline.analyze(FRAGMENT, 'ts'), TypeError);
    });
  });
});

describe('AnalysisPipeline: nothing to search is "not checked", never "no source found" (review #82 A2)', () => {
  it('returns not-checked (insufficient-code) without any request when no query can be built', async () => {
    const { pipeline, search } = setup(new FakeSearch([candidate('gnu/checksum', 'a = 1')]));

    const outcome = await pipeline.analyze('a = 1\nb = 2\nc = a + b', 'python');

    assert.deepStrictEqual(outcome, { status: 'not-checked', notCheckedReason: 'insufficient-code', findings: [] });
    assert.strictEqual(search.networkCalls, 0);
  });

  it('also when the only long words were secrets or strings', async () => {
    const { pipeline, search } = setup(new FakeSearch([]), { minLines: 1 });

    const outcome = await pipeline.analyze('const databasePassword = "Sup3rSecretValue99";', 'typescript');

    assert.strictEqual(outcome.status, 'not-checked');
    assert.strictEqual(outcome.notCheckedReason, 'insufficient-code');
    assert.strictEqual(search.networkCalls, 0);
  });
});

describe('AnalysisPipeline: a query GitHub rejects is "not checked", not offline (review #82 A3)', () => {
  it('maps HTTP 422 to not-checked / query-rejected', async () => {
    const search = new FakeSearch();
    search.searchError = new GitHubApiError(422, 'Validation Failed');

    const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

    assert.deepStrictEqual(outcome, { status: 'not-checked', notCheckedReason: 'query-rejected', findings: [] });
  });

  it('keeps other GitHub errors as offline', async () => {
    const search = new FakeSearch();
    search.searchError = new GitHubApiError(503);
    assert.strictEqual((await setup(search).pipeline.analyze(FRAGMENT, 'ts')).status, 'offline');
  });
});

describe('AnalysisPipeline: at least 8 distinctive identifiers before searching (review #82 A8)', () => {
  const searchable = (fragment: string) => candidate('gnu/everything', fileContaining(fragment));

  it("Yusuf's React/ReactDOM/App imports: not checked, no request and no alert", async () => {
    const imports = ["import React from 'react';", "import ReactDOM from 'react-dom';", "import App from './App';"].join('\n');
    const search = new FakeSearch([searchable(imports)], { 'gnu/everything': { spdxId: 'GPL-3.0', name: 'GPL-3.0' } });

    const outcome = await setup(search).pipeline.analyze(imports, 'javascript');

    assert.deepStrictEqual(outcome, { status: 'not-checked', notCheckedReason: 'insufficient-code', findings: [] });
    assert.strictEqual(search.networkCalls, 0);
  });

  it('does not count require, re-export, using or package lines', async () => {
    const boilerplate = [
      "const express = require('express');",
      "const bodyParser = require('body-parser');",
      "export { createServer, configureRoutes } from './server';",
      "export * from './middleware';",
      'export default applicationFactory;',
      'from collections import OrderedDict, defaultdict',
      'using System.Collections.Generic;',
      'package com.example.inventory;'
    ].join('\n');
    const search = new FakeSearch([searchable(boilerplate)]);

    const outcome = await setup(search).pipeline.analyze(boilerplate, 'javascript');

    assert.strictEqual(outcome.status, 'not-checked');
    assert.strictEqual(search.networkCalls, 0);
  });

  it('needs 8 distinct identifiers, language keywords excluded: 7 are not enough, 8 are', async () => {
    // function/const/let/return are keywords; seven distinct identifiers:
    // combine, total, alpha, bravo, charlie, foxtrot, result.
    const seven = 'function combine() { const total = alpha + bravo + charlie + foxtrot; let result = total; return result; }';
    const eight = seven.replace('+ foxtrot', '+ foxtrot + golfing');

    const few = setup(new FakeSearch([]), { minLines: 1 });
    assert.strictEqual((await few.pipeline.analyze(seven, 'javascript')).status, 'not-checked');
    assert.strictEqual(few.search.networkCalls, 0);

    const enough = setup(new FakeSearch([]), { minLines: 1 });
    assert.strictEqual((await enough.pipeline.analyze(eight, 'javascript')).status, 'ok');
    assert.strictEqual(enough.search.searchQueries.length, 1);
  });

  it('counts the identifiers of an exported function (only re-exports are boilerplate)', async () => {
    const search = new FakeSearch([]);
    await setup(search).pipeline.analyze(FRAGMENT, 'typescript');
    assert.strictEqual(search.searchQueries.length, 1);
  });
});

describe('AnalysisPipeline: a license GitHub could not identify is "Unknown", not "No license" (review #82 A5)', () => {
  it('reports it as medium, shown as "Unknown", asking for a manual review', async () => {
    const search = new FakeSearch(
      [candidate('acme/custom-license', fileContaining(FRAGMENT))],
      { 'acme/custom-license': { spdxId: UNKNOWN_LICENSE, name: UNKNOWN_LICENSE_LABEL } }
    );

    const [finding] = (await setup(search).pipeline.analyze(FRAGMENT, 'ts')).findings;

    assert.strictEqual(finding.severity, 'medium');
    assert.strictEqual(finding.license, 'Unknown');
    assert.ok(finding.reason.includes('has a license GitHub could not identify; review it manually'), finding.reason);
    assert.ok(!/all rights|no license/i.test(finding.reason), finding.reason);
  });

  it('keeps "No license (all rights reserved)" for a repository without a license', async () => {
    const search = new FakeSearch([candidate('someone/unlicensed', fileContaining(FRAGMENT))]);
    const [finding] = (await setup(search).pipeline.analyze(FRAGMENT, 'ts')).findings;
    assert.strictEqual(finding.license, NO_LICENSE_LABEL);
    assert.ok(/all rights are reserved/.test(finding.reason), finding.reason);
  });
});

describe('AnalysisPipeline: a failing session lookup is "not signed in" (review #82 A7)', () => {
  it('returns not-signed-in when getToken() rejects (e.g. vscode.authentication.getSession fails)', async () => {
    const { pipeline, deps, search } = setup(new FakeSearch([candidate('gnu/checksum', FRAGMENT)]));
    deps.getToken = async () => {
      throw new Error('The GitHub authentication provider is not available');
    };

    const outcome = await pipeline.analyze(FRAGMENT, 'typescript');

    assert.deepStrictEqual(outcome, { status: 'not-signed-in', findings: [] });
    assert.strictEqual(search.networkCalls, 0);
  });
});

describe('AnalysisPipeline: manual analyses work on any size (Analyze Selection / Analyze File)', () => {
  // Two lines, but 8 distinctive identifiers (needed since review #82 A8).
  const twoLines =
    'const accumulatedChecksum = computeRollingChecksum(payloadBuffer, windowSize, seedValue, chunkOffset);\n' +
    'return finaliseDigest(accumulatedChecksum, chunkOffset, trailerBytes);';

  it('still skips a short automatic paste', async () => {
    const { pipeline, search } = setup(new FakeSearch([]), { minLines: 5 });
    assert.strictEqual((await pipeline.analyze(twoLines, 'ts')).status, 'too-short');
    assert.strictEqual(search.networkCalls, 0);
  });

  it('analyses a short fragment when the user asked for it', async () => {
    const search = new FakeSearch([candidate('gnu/checksum', fileContaining(twoLines))], { 'gnu/checksum': { spdxId: 'GPL-3.0' } });
    const { pipeline } = setup(search, { minLines: 5 });

    const outcome = await pipeline.analyze(twoLines, 'ts', { ignoreMinLines: true });

    assert.strictEqual(outcome.status, 'ok');
    assert.strictEqual(outcome.findings.length, 1);
    assert.strictEqual(outcome.findings[0].severity, 'high');
  });

  it('never analyses an empty fragment, even when asked', async () => {
    const { pipeline, search } = setup(new FakeSearch([]));
    assert.strictEqual((await pipeline.analyze('  \n\n ', 'ts', { ignoreMinLines: true })).status, 'too-short');
    assert.strictEqual(search.networkCalls, 0);
  });
});

describe('AnalysisPipeline: the canonical source wins over repositories that vendored the code (acceptance bug 5)', () => {
  const EXPRESS_LINES = [
    'res.sendFile = function sendFile(path, options, callback) {',
    '  var done = callback;',
    '  var req = this.req;',
    '  var res = this;',
    '  var next = req.next;',
    '  var opts = options || {};',
    "  if (!path) { throw new TypeError('path argument is required to res.sendFile'); }",
    "  if (typeof path !== 'string') { throw new TypeError('path must be a string to res.sendFile'); }",
    '  if (!opts.root && !isAbsolute(path)) { throw new TypeError(\'path must be absolute or specify root\'); }',
    '  var pathname = encodeURI(path);',
    '  var file = send(req, pathname, opts);',
    '  sendfile(res, file, opts, function (err) { if (done) return done(err); next(err); });',
    '};'
  ];
  const EXPRESS = EXPRESS_LINES.join('\n');
  const STAR_DEFENDERS = 'Eric-Gurt/StarDefenders2D';
  const EXPRESS_REPO = 'expressjs/express';

  it('picks expressjs/express (MIT, 65000 stars) over StarDefenders2D (GPL-3.0, 3 stars) at the same similarity', async () => {
    const search = new FakeSearch(
      [candidate(STAR_DEFENDERS, EXPRESS, 'node_modules/express/lib/response.js'), candidate(EXPRESS_REPO, EXPRESS, 'lib/response.js')],
      { [STAR_DEFENDERS]: { spdxId: 'GPL-3.0' }, [EXPRESS_REPO]: { spdxId: 'MIT' } },
      { [STAR_DEFENDERS]: { fork: false, stars: 3 }, [EXPRESS_REPO]: { fork: false, stars: 65000 } }
    );

    const outcome = await setup(search).pipeline.analyze(EXPRESS, 'javascript');

    assert.strictEqual(outcome.status, 'ok');
    assert.strictEqual(outcome.findings.length, 1, 'one canonical source per fragment');
    const [finding] = outcome.findings;
    assert.strictEqual(finding.sourceRepo, EXPRESS_REPO);
    assert.strictEqual(finding.license, 'MIT');
    assert.strictEqual(finding.severity, 'low');
    assert.strictEqual(finding.similarity, 1);
  });

  it('prefers a non-fork over a fork, even when the fork has more stars', async () => {
    const search = new FakeSearch(
      [candidate('someone/express-fork', EXPRESS), candidate(EXPRESS_REPO, EXPRESS)],
      { 'someone/express-fork': { spdxId: 'GPL-3.0' }, [EXPRESS_REPO]: { spdxId: 'MIT' } },
      { 'someone/express-fork': { fork: true, stars: 90000 }, [EXPRESS_REPO]: { fork: false, stars: 65000 } }
    );

    const outcome = await setup(search).pipeline.analyze(EXPRESS, 'javascript');

    assert.deepStrictEqual(outcome.findings.map((f) => f.sourceRepo), [EXPRESS_REPO]);
  });

  it('breaks a tie of fork flag and stars with the similarity', async () => {
    const nearly = [...EXPRESS_LINES.slice(0, 11), '};'].join('\n');
    const search = new FakeSearch(
      [candidate('b/nearly', nearly), candidate('a/exact', EXPRESS)],
      { 'b/nearly': { spdxId: 'MIT' }, 'a/exact': { spdxId: 'GPL-3.0' } },
      { 'b/nearly': { stars: 10 }, 'a/exact': { stars: 10 } }
    );

    const outcome = await setup(search, { threshold: 0.5 }).pipeline.analyze(EXPRESS, 'javascript');

    assert.deepStrictEqual(outcome.findings.map((f) => f.sourceRepo), ['a/exact']);
  });

  it('keeps a candidate whose metadata failed, ranked by similarity only (its license read on its own)', async () => {
    const nearly = [...EXPRESS_LINES.slice(0, 11), '};'].join('\n');
    const search = new FakeSearch(
      [candidate('popular/nearly', nearly), candidate('origin/exact', EXPRESS)],
      { 'popular/nearly': { spdxId: 'MIT' }, 'origin/exact': { spdxId: 'GPL-3.0' } },
      { 'popular/nearly': { stars: 50000 }, 'origin/exact': { error: new GitHubApiError(500) } }
    );

    const outcome = await setup(search, { threshold: 0.5 }).pipeline.analyze(EXPRESS, 'javascript');

    assert.strictEqual(outcome.status, 'ok');
    assert.deepStrictEqual(outcome.findings.map((f) => f.sourceRepo), ['origin/exact'], 'the most similar keeps its place');
    assert.strictEqual(outcome.findings[0].license, 'GPL-3.0');
    assert.deepStrictEqual(search.licenseRequests, ['origin/exact']);
  });

  it('falls back to the similarity order when no metadata can be read, never dropping the result', async () => {
    const nearly = [...EXPRESS_LINES.slice(0, 11), '};'].join('\n');
    const failing = { error: new GitHubApiError(502) };
    const search = new FakeSearch(
      [candidate('b/nearly', nearly), candidate('a/exact', EXPRESS)],
      { 'b/nearly': { spdxId: 'MIT' }, 'a/exact': { spdxId: 'GPL-3.0' } },
      { 'b/nearly': failing, 'a/exact': failing }
    );

    const outcome = await setup(search, { threshold: 0.5 }).pipeline.analyze(EXPRESS, 'javascript');

    assert.strictEqual(outcome.status, 'ok');
    assert.deepStrictEqual(outcome.findings.map((f) => f.sourceRepo), ['a/exact']);
    assert.strictEqual(outcome.findings[0].severity, 'high');
  });
});

describe('AnalysisPipeline: the path of the matched file (acceptance bug 3)', () => {
  it('gives the path of the matched source file of a GitHub finding', async () => {
    const search = new FakeSearch([candidate('gnu/checksum-tools', fileContaining(FRAGMENT), 'lib/checksum/rolling.c')], {
      'gnu/checksum-tools': { spdxId: 'GPL-3.0' }
    });

    const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'typescript');

    assert.strictEqual(outcome.findings[0].sourcePath, 'lib/checksum/rolling.c');
  });

  it('gives no path for a license found in a header (there is no repository file)', async () => {
    const outcome = await setup().pipeline.analyze(GPL_HEADER_FRAGMENT, 'c');

    assert.strictEqual(outcome.findings.length, 1);
    assert.strictEqual(outcome.findings[0].sourcePath, undefined);
  });
});

describe('assessLicense: the project\'s own license wins over the restricted list (acceptance bug 8)', () => {
  const gplProject: ProjectPolicy = { ...MIT_POLICY, projectLicense: 'GPL-3.0' };

  it('GPL-3.0 in a GPL-3.0 project with the default restricted licenses (which include GPL-3.0) is low', () => {
    assert.ok(gplProject.restrictedLicenses.includes('GPL-3.0'), 'the default list restricts GPL-3.0');

    const { severity, reason } = assessLicense('GPL-3.0', gplProject, 'gnu/coreutils');

    assert.strictEqual(severity, 'low');
    assert.ok(/compatible/.test(reason) && !/restricted/.test(reason), reason);
  });

  it('a GPL-3.0 project still gets AGPL-3.0 code reported as high', () => {
    assert.strictEqual(assessLicense('AGPL-3.0', gplProject, 'mongodb/mongo').severity, 'high');
  });

  it('a GitHub match under the project license gives a low finding', async () => {
    const search = new FakeSearch([candidate('gnu/checksum-tools', FRAGMENT)], { 'gnu/checksum-tools': { spdxId: 'GPL-3.0' } });

    const outcome = await setup(search, { policy: gplProject }).pipeline.analyze(FRAGMENT, 'ts');

    assert.strictEqual(outcome.findings[0].severity, 'low');
  });
});

describe('AnalysisPipeline: similarity first; fork and stars only break near ties (review #85, Malyus20)', () => {
  /** The fragment without its second line: 88% similar. */
  const SIMILAR_88 = FRAGMENT_LINES.filter((_, index) => index !== 1).join('\n');

  it('a 100% GPL-3.0 match with 40 stars beats an 88% MIT match with 50000 stars', async () => {
    const search = new FakeSearch(
      [candidate('big/similar', SIMILAR_88), candidate('small/original', FRAGMENT)],
      { 'big/similar': { spdxId: 'MIT' }, 'small/original': { spdxId: 'GPL-3.0' } },
      { 'big/similar': { stars: 50000 }, 'small/original': { stars: 40 } }
    );

    const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

    assert.ok(outcome.findings.length === 1 && Math.abs(outcome.findings[0].similarity - 1) < 1e-9);
    assert.deepStrictEqual(outcome.findings.map((f) => [f.sourceRepo, f.license, f.severity]), [['small/original', 'GPL-3.0', 'high']]);
  });

  it('a 100% GPL-3.0 fork beats an 88% MIT non-fork with 1 star', async () => {
    const search = new FakeSearch(
      [candidate('mit/one-star', SIMILAR_88), candidate('gpl/fork', FRAGMENT)],
      { 'mit/one-star': { spdxId: 'MIT' }, 'gpl/fork': { spdxId: 'GPL-3.0' } },
      { 'mit/one-star': { fork: false, stars: 1 }, 'gpl/fork': { fork: true, stars: 0 } }
    );

    const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

    assert.deepStrictEqual(outcome.findings.map((f) => [f.sourceRepo, f.severity]), [['gpl/fork', 'high']]);
  });
});

describe('AnalysisPipeline: a rate-limited first candidate falls back to a tied one already read (review #85, minor)', () => {
  const rateLimited = () => ({ error: new RateLimitError(403, { 'x-ratelimit-remaining': '0' }), licenseError: new RateLimitError(429, {}) });

  it('reports the other 100% match whose metadata was read, instead of ending as rate-limited', async () => {
    const search = new FakeSearch(
      [candidate('first/limited', FRAGMENT), candidate('second/read', FRAGMENT)],
      { 'second/read': { spdxId: 'GPL-3.0' } },
      { 'first/limited': rateLimited(), 'second/read': { stars: 5 } }
    );

    const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

    assert.strictEqual(outcome.status, 'ok');
    assert.deepStrictEqual(outcome.findings.map((f) => [f.sourceRepo, f.severity]), [['second/read', 'high']]);
  });

  it('stays rate-limited rather than report a less similar match (it could hide the real source)', async () => {
    const search = new FakeSearch(
      [candidate('first/limited', FRAGMENT), candidate('second/similar', FRAGMENT_LINES.filter((_, i) => i !== 1).join('\n'))],
      { 'second/similar': { spdxId: 'MIT' } },
      { 'first/limited': rateLimited(), 'second/similar': { stars: 5 } }
    );

    const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

    assert.strictEqual(outcome.status, 'rate-limited');
    assert.deepStrictEqual(outcome.findings, []);
  });
});
