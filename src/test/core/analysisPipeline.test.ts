import 'mocha';
import * as assert from 'assert';
import {
  AnalysisPipeline,
  AnalysisPipelineDeps,
  CandidateSearch,
  MAX_LICENSED_MATCHES
} from '../../core/analysisPipeline';
import type { ProjectPolicy } from '../../config/configManager';
import { DEFAULT_ALLOWED_LICENSES, DEFAULT_RESTRICTED_LICENSES } from '../../config/configManager';
import { NO_LICENSE_LABEL, UNKNOWN_LICENSE_LABEL } from '../../licenses/licenseDetector';
import { AuthenticationError, GitHubApiError, NetworkError, RateLimitError } from '../../network/errors';
import { RateLimitHandler } from '../../network/rateLimitHandler';
import type { SearchCandidateContent } from '../../search/similarity';
import { LicenseInfo, NO_LICENSE, UNKNOWN_LICENSE } from '../../types';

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

class FakeSearch implements CandidateSearch {
  public readonly searchQueries: string[] = [];
  public readonly licenseRequests: string[] = [];
  public searchError?: Error;
  public licenseError?: Error;

  public constructor(
    public candidates: SearchCandidateContent[] = [],
    public licenses: Record<string, LicenseInfo> = {}
  ) {}

  public async searchCandidates(query: string): Promise<readonly SearchCandidateContent[]> {
    this.searchQueries.push(query);
    if (this.searchError) {
      throw this.searchError;
    }
    return this.candidates;
  }

  public async fetchRepositoryLicense(fullName: string): Promise<LicenseInfo> {
    this.licenseRequests.push(fullName);
    if (this.licenseError) {
      throw this.licenseError;
    }
    return this.licenses[fullName] ?? { spdxId: NO_LICENSE, name: NO_LICENSE_LABEL };
  }

  public get networkCalls(): number {
    return this.searchQueries.length + this.licenseRequests.length;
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
      assert.deepStrictEqual(search.licenseRequests, ['gnu/checksum-tools']);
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

    it(`makes at most 1 search call and ${MAX_LICENSED_MATCHES} license calls, keeping the best matches first`, async () => {
      const partial = (lines: number) => FRAGMENT_LINES.slice(0, lines).join('\n');
      const search = new FakeSearch(
        [
          candidate('r/seven', partial(7)),
          candidate('r/full', FRAGMENT),
          candidate('r/nine', partial(9)),
          candidate('r/eight', partial(8)),
          candidate('r/six', partial(6))
        ],
        {
          'r/full': { spdxId: 'GPL-3.0' },
          'r/nine': { spdxId: 'MIT' },
          'r/eight': { spdxId: 'AGPL-3.0' },
          'r/seven': { spdxId: 'GPL-2.0' },
          'r/six': { spdxId: 'GPL-2.0' }
        }
      );

      const outcome = await setup(search, { threshold: 0.1 }).pipeline.analyze(FRAGMENT, 'ts');

      assert.strictEqual(search.searchQueries.length, 1);
      assert.strictEqual(search.licenseRequests.length, MAX_LICENSED_MATCHES);
      assert.deepStrictEqual(outcome.findings.map((f) => f.sourceRepo), ['r/full', 'r/nine', 'r/eight']);
      const similarities = outcome.findings.map((f) => f.similarity);
      assert.deepStrictEqual([...similarities].sort((a, b) => b - a), similarities);
    });

    it('fetches the license of a repository only once when several of its files match', async () => {
      const search = new FakeSearch(
        [candidate('gnu/tools', FRAGMENT, 'a.ts'), candidate('gnu/tools', FRAGMENT, 'b.ts'), candidate('acme/lib', FRAGMENT)],
        { 'gnu/tools': { spdxId: 'GPL-3.0' }, 'acme/lib': { spdxId: 'MIT' } }
      );

      const outcome = await setup(search).pipeline.analyze(FRAGMENT, 'ts');

      assert.deepStrictEqual(search.licenseRequests.sort(), ['acme/lib', 'gnu/tools']);
      assert.deepStrictEqual(outcome.findings.map((f) => f.sourceRepo).sort(), ['acme/lib', 'gnu/tools']);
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
