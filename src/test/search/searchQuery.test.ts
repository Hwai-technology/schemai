import 'mocha';
import * as assert from 'assert';
import { SimilarityCalculator } from '../../search/similarity';
import { GitHubSearchClient } from '../../search/githubSearchClient';
import { MAX_QUERY_LENGTH } from '../../search/searchQuery';

/**
 * Review of #82, point A1: the code search query is sent to GitHub, so it must
 * never carry a secret from the pasted code. Strings, comments and anything
 * that looks like a credential are removed before choosing the query tokens;
 * the similarity score still uses the full text.
 */

/** Ordinary code around the secrets, so a query can still be built from it. */
const SURROUNDING_CODE = [
  'export async function createDatabaseConnection(connectionOptions: PoolOptions) {',
  '  const connectionPool = await establishConnectionPool(connectionOptions);',
  '  registerShutdownHandler(connectionPool);',
  '  return connectionPool;',
  '}'
].join('\n');

/**
 * GitHub-format fake tokens are built at runtime, like in noTokenLeak.test.ts,
 * so no token-shaped literal is committed (that test scans the repository).
 */
const fakeGitHubToken = (prefix: string): string => prefix + '_' + 'FAKE1234567890abcdef'.repeat(2).slice(0, 36);
const GHP = fakeGitHubToken('ghp');

/** The other credential-shaped fakes are assembled at runtime too, so secret scanners never see a literal. */
const fakeOf = (...parts: string[]): string => parts.join('');
const STRIPE_RESTRICTED = fakeOf('rk_', 'live_', '51HxQyZ2eZvKYlo2C0', 'rNotRealAtAll');
const OPENAI_STYLE = fakeOf('sk-', 'proj-', 'AbCdEfGhIjKlMnOpQrStUvWx');
const AWS_KEY_ID = fakeOf('AKIA', 'IOSFODNN7', 'EXAMPLE');
const SLACK = fakeOf('xox', 'b-', '123456789012-', 'abcdefghijklmnopqrstuvwx');
const GOOGLE = fakeOf('AIza', 'SyDdI0hCZtE6vySjMm-', 'WEfRq3CPzqKqqsHI');
const JWT = fakeOf('eyJhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U');

const queryOf = (fragment: string): string => SimilarityCalculator.buildOptimizedQuery(fragment);

/** No query token may be (part of) the secret, and the secret may not appear in the query. */
const assertNoLeak = (query: string, secret: string): void => {
  assert.ok(!query.includes(secret), `query leaks "${secret}": ${query}`);
  for (const token of query.split(/\s+/).filter((t) => t.length > 0)) {
    assert.ok(!secret.includes(token), `query token "${token}" comes from the secret "${secret}": ${query}`);
  }
};

describe('Search query: secrets never reach GitHub (review #82 A1)', () => {
  it("Yusuf's example: neither the GitHub token nor the database password is sent", () => {
    const fragment = [
      `const githubAccessToken = "${GHP}";`,
      'const databasePassword = "hunter2CorrectHorseBattery";',
      SURROUNDING_CODE
    ].join('\n');

    const query = queryOf(fragment);

    assertNoLeak(query, GHP);
    assertNoLeak(query, 'hunter2CorrectHorseBattery');
    assert.ok(!/githubAccessToken|databasePassword/.test(query), `secret-named identifiers are not sent: ${query}`);
    assert.ok(query.includes('createDatabaseConnection'), `the code itself is still searched: ${query}`);
  });

  it("Yusuf's #83 example: a quoted password on one line is not sent", () => {
    const query = queryOf(['const databasePassword = "Sup3rSecretValue99";', SURROUNDING_CODE].join('\n'));
    assertNoLeak(query, 'Sup3rSecretValue99');
    assert.ok(!query.includes('databasePassword'), query);
  });

  it('drops the values of unquoted .env lines', () => {
    const fragment = [
      `GITHUB_TOKEN=${GHP}`,
      'DATABASE_URL=postgres://admin:hunter2pass@db.internal:5432/application',
      'SESSION_SIGNING_KEY=k8s9d7f6g5h4j3k2',
      `export STRIPE_RESTRICTED=${STRIPE_RESTRICTED}`,
      'FEATURE_FLAGS_ENDPOINT=internalFlagsService',
      SURROUNDING_CODE
    ].join('\n');

    const query = queryOf(fragment);

    for (const secret of [
      GHP,
      'hunter2pass',
      'k8s9d7f6g5h4j3k2',
      STRIPE_RESTRICTED,
      'internalFlagsService'
    ]) {
      assertNoLeak(query, secret);
    }
  });

  it('drops # comments, // comments and /* */ comments', () => {
    const fragment = [
      '# rotate the CorrectHorseBatteryStaple credential every month',
      '// staging uses TemporaryStagingCredential until Friday',
      '/* fallback: BackupAdministratorPassphrase */',
      SURROUNDING_CODE
    ].join('\n');

    const query = queryOf(fragment);

    for (const secret of ['CorrectHorseBatteryStaple', 'TemporaryStagingCredential', 'BackupAdministratorPassphrase']) {
      assertNoLeak(query, secret);
    }
  });

  it('drops string and template literals, single- and multi-line', () => {
    const fragment = [
      "const greeting = 'SingleQuotedSecretValue';",
      'const banner = `TemplateLiteralSecretValue ${userDisplayName}',
      'continued on MultilineTemplateSecretValue`;',
      SURROUNDING_CODE
    ].join('\n');

    const query = queryOf(fragment);

    for (const secret of ['SingleQuotedSecretValue', 'TemplateLiteralSecretValue', 'MultilineTemplateSecretValue']) {
      assertNoLeak(query, secret);
    }
  });

  const unquotedSecrets: Array<[string, string]> = [
    ['GitHub OAuth token', fakeGitHubToken('gho')],
    ['GitHub user-to-server token', fakeGitHubToken('ghu')],
    ['GitHub server-to-server token', fakeGitHubToken('ghs')],
    ['GitHub refresh token', fakeGitHubToken('ghr')],
    ['GitHub fine-grained token', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz'],
    ['OpenAI-style key', OPENAI_STYLE],
    ['AWS access key id', AWS_KEY_ID],
    ['Slack token', SLACK],
    ['Google API key', GOOGLE],
    ['JWT', JWT],
    ['long token mixing letters and digits', 'a8f5f167f44f4964e6c998dee827110c']
  ];

  for (const [kind, secret] of unquotedSecrets) {
    it(`drops an unquoted ${kind}`, () => {
      const query = queryOf([`registerCredentialValue(${secret});`, SURROUNDING_CODE].join('\n'));
      assertNoLeak(query, secret);
    });
  }

  it('drops identifiers that name secrets (password, passwd, secret, token, apikey, api_key, private)', () => {
    const fragment = [
      'loadConfiguration(adminPasswordHash, legacyPasswdEntry, clientSecretValue);',
      'loadConfiguration(refreshTokenStore, stripeApiKeyValue, mailgun_api_key_value, privateSigningMaterial);',
      SURROUNDING_CODE
    ].join('\n');

    const query = queryOf(fragment);

    assert.ok(!/password|passwd|secret|token|apikey|api_key|private/i.test(query), query);
  });

  it('still scores similarity on the full text (a verbatim copy with secrets is 1)', async () => {
    const fragment = ['const databasePassword = "hunter2CorrectHorseBattery";', SURROUNDING_CODE].join('\n');
    let sentQuery = '';

    const [match] = await SimilarityCalculator.searchAndSortBySimilarity(fragment, async (query) => {
      sentQuery = query;
      return [{ repository: 'acme/db', url: 'https://github.com/acme/db/blob/x/db.ts', path: 'db.ts', content: fragment }];
    });

    assertNoLeak(sentQuery, 'hunter2CorrectHorseBattery');
    assert.strictEqual(match.similarity, 1);
  });

  it('GitHubSearchClient.searchCode (legacy path) does not send secrets either', async () => {
    let capturedUrl = '';
    const client = new GitHubSearchClient('t', async (url: string) => {
      capturedUrl = url;
      return { items: [] };
    });

    await client.searchCode(['const databasePassword = "hunter2CorrectHorseBattery";', SURROUNDING_CODE].join('\n'));

    const sent = decodeURIComponent(capturedUrl);
    assert.ok(sent.length > 0, 'a query must be sent');
    assert.ok(!sent.includes('hunter2'), sent);
    assert.ok(!sent.includes('databasePassword'), sent);
  });
});

describe('Search query: at most 256 characters, whole identifiers only (review #82 A3)', () => {
  it('never exceeds MAX_QUERY_LENGTH (256) and cuts whole identifiers, never inside one', () => {
    const longNames = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'].map(
      (word) => `${word.toLowerCase()}${'VeryLongDescriptiveSegment'.repeat(4)}Handler`
    );
    const fragment = longNames.map((name) => `${name}(requestContext);`).join('\n');

    const query = queryOf(fragment);

    assert.strictEqual(MAX_QUERY_LENGTH, 256);
    assert.ok(query.length > 0, 'a query is still built');
    assert.ok(query.length <= MAX_QUERY_LENGTH, `query has ${query.length} characters`);
    for (const token of query.split(' ')) {
      assert.ok(longNames.includes(token) || token === 'requestContext', `"${token}" is not a whole identifier`);
    }
  });

  it('skips an identifier longer than the limit instead of cutting it', () => {
    const huge = `generated${'Segment'.repeat(50)}`;
    const query = queryOf(`${huge}(firstArgument, secondArgument);`);
    assert.ok(!query.includes('Segment'), query);
    assert.ok(query.includes('secondArgument'), query);
  });
});
