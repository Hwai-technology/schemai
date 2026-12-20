import 'mocha';
import * as assert from 'assert';
import { performance } from 'perf_hooks';
import { AnalysisPipeline } from '../../core/analysisPipeline';
import { DEFAULT_ALLOWED_LICENSES, DEFAULT_RESTRICTED_LICENSES } from '../../config/configManager';
import { DEFAULT_MIN_FRAGMENT_LINES, DEFAULT_SIMILARITY_THRESHOLD } from '../../config/settings';
import type { HttpResponse } from '../../network/httpRequester';
import { RateLimitHandler } from '../../network/rateLimitHandler';
import { GitHubSearchClient } from '../../search/githubSearchClient';

/**
 * QA T3 / HU-07: a complete analysis of a 30-line fragment through the real
 * search pipeline (GitHubSearchClient + AnalysisPipeline) must finish in 15 s
 * or less. Only the HTTP layer is faked, with a realistic latency per request,
 * so the test never reaches the internet.
 */
const LATENCY_MS = 150;
const BUDGET_MS = 15_000;

const FRAGMENT = Array.from(
  { length: 30 },
  (_, i) => `  const telemetryStage${i} = initializeTelemetryStageProcessor(configurationSection${i}, metricCollector${i});`
).join('\n');

const COPIED_FILE = [
  '// SPDX header intentionally missing: the license comes from the repository',
  ...Array.from({ length: 50 }, (_, i) => `export const unrelatedSetting${i} = readSetting('unrelated${i}');`),
  FRAGMENT,
  ...Array.from({ length: 50 }, (_, i) => `export function trailingHelper${i}() { return ${i}; }`)
].join('\n');

const items = Array.from({ length: 5 }, (_, i) => ({
  path: `src/stage${i}.ts`,
  url: `https://api.github.com/repositories/${i}/contents/src/stage${i}.ts?ref=sha${i}`,
  html_url: `https://github.com/org${i}/telemetry/blob/sha${i}/src/stage${i}.ts`,
  repository: { full_name: `org${i}/telemetry` }
}));

const respond = (url: string): HttpResponse => {
  if (url.startsWith('https://api.github.com/search/code?')) {
    return { status: 200, headers: {}, body: JSON.stringify({ total_count: items.length, items }) };
  }
  const contents = /\/repos\/org(\d)\/telemetry\/contents\//.exec(url);
  if (contents) {
    // org0 holds a verbatim copy; the others only share a few lines.
    const body = contents[1] === '0' ? COPIED_FILE : FRAGMENT.split('\n').slice(0, 3).join('\n');
    return { status: 200, headers: {}, body };
  }
  if (/\/repos\/org\d\/telemetry$/.test(url)) {
    const body = { fork: false, stargazers_count: 12, license: { spdx_id: 'GPL-3.0', name: 'GNU GPL v3' } };
    return { status: 200, headers: {}, body: JSON.stringify(body) };
  }
  if (url.endsWith('/license')) {
    return { status: 200, headers: {}, body: JSON.stringify({ license: { spdx_id: 'GPL-3.0', name: 'GNU GPL v3' } }) };
  }
  return { status: 404, headers: {}, body: '{}' };
};

describe('QA T3 / HU-07: search pipeline performance benchmark', function () {
  this.timeout(BUDGET_MS + 5_000);

  it(`analyses a 30-line fragment end to end with ${LATENCY_MS} ms per GitHub request in 15 s or less`, async () => {
    let requests = 0;
    const requester = async (url: string): Promise<HttpResponse> => {
      requests++;
      await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
      return respond(url);
    };

    const client = new GitHubSearchClient(async () => 'gho_benchmark', undefined, requester);
    const pipeline = new AnalysisPipeline({
      search: client,
      getPolicy: () => ({
        projectLicense: 'MIT',
        allowedLicenses: [...DEFAULT_ALLOWED_LICENSES],
        restrictedLicenses: [...DEFAULT_RESTRICTED_LICENSES]
      }),
      getThreshold: () => DEFAULT_SIMILARITY_THRESHOLD,
      getMinLines: () => DEFAULT_MIN_FRAGMENT_LINES,
      getToken: async () => 'gho_benchmark',
      rateLimit: new RateLimitHandler()
    });

    const start = performance.now();
    const outcome = await pipeline.analyze(FRAGMENT, 'typescript');
    const elapsedMs = performance.now() - start;

    assert.ok(elapsedMs <= BUDGET_MS, `analysis took ${elapsedMs.toFixed(0)} ms, budget is ${BUDGET_MS} ms`);
    assert.strictEqual(outcome.status, 'ok');
    assert.strictEqual(outcome.findings.length, 1, 'only the verbatim copy reaches the default threshold');
    assert.strictEqual(outcome.findings[0].sourceRepo, 'org0/telemetry');
    assert.strictEqual(outcome.findings[0].severity, 'high');
    assert.strictEqual(outcome.findings[0].similarity, 1);
    // 1 search + 5 content downloads + 1 repository lookup (license, fork, stars).
    assert.strictEqual(requests, 7);
    assert.ok(
      elapsedMs < LATENCY_MS * 6,
      `content downloads must run in parallel (took ${elapsedMs.toFixed(0)} ms for ${requests} requests)`
    );
  });
});
