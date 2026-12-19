import 'mocha';
import * as assert from 'assert';
import { redactSecrets } from '../../llm/redactSecrets';

// Token-shaped values are built at runtime, so none is ever committed.
const GITHUB = 'ghp_' + 'A'.repeat(36);
const LLM = 'sk-' + 'b1'.repeat(16);
const AWS = 'AKIA' + 'Z'.repeat(16);

describe('redactSecrets (P11)', () => {
  it('removes known token formats', () => {
    const out = redactSecrets(`a("${GITHUB}"); b("${LLM}"); c("${AWS}");`);
    for (const secret of [GITHUB, LLM, AWS]) {
      assert.ok(!out.includes(secret), `leaked ${secret.slice(0, 4)}...`);
    }
    assert.ok(out.includes('[REDACTED]'));
  });

  it('removes values assigned to secret-looking names, in any common syntax', () => {
    const out = redactSecrets(
      ['const dbPassword = "hunter2-prod";', "api_key: 'abc-123-xyz'", 'CLIENT_SECRET=plainvalue99'].join('\n')
    );
    for (const value of ['hunter2-prod', 'abc-123-xyz', 'plainvalue99']) {
      assert.ok(!out.includes(value), `leaked ${value}`);
    }
    assert.ok(out.includes('dbPassword'), 'the name is kept so the code still makes sense');
  });

  it('removes private keys, e-mail addresses and the user name in local paths', () => {
    const pem = '-----BEGIN RSA PRIVATE ' + 'KEY-----\nMIIabc\n-----END RSA PRIVATE ' + 'KEY-----';
    const out = redactSecrets(`${pem}\n// by jane.doe@example.com\nopen("C:\\\\Users\\\\jane\\\\x"); open("/home/jane/y")`);
    assert.ok(!out.includes('MIIabc'));
    assert.ok(!out.includes('jane'));
  });

  it('leaves ordinary code and license headers unchanged', () => {
    const code = '// GNU General Public License v3\nfunction add(a, b) { return a + b; }\nconst tokens = line.split(" ");';
    assert.strictEqual(redactSecrets(code), code);
  });
});
