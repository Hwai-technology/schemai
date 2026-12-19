import 'mocha';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'));

describe('LLM settings and commands in package.json (P11)', () => {
  it('offers DeepSeek and keeps the local model as the default', () => {
    const provider = pkg.contributes.configuration.properties['schemaAI.llmProvider'];
    assert.ok(provider.enum.includes('deepseek'));
    assert.strictEqual(provider.default, 'local');
  });

  it('does not let an opened repository choose where the code is sent', () => {
    for (const name of ['llmProvider', 'llmEndpoint', 'llmModel']) {
      assert.strictEqual(pkg.contributes.configuration.properties[`schemaAI.${name}`].scope, 'application', name);
    }
  });

  it('declares the commands for the API key', () => {
    const ids = pkg.contributes.commands.map((c: { command: string }) => c.command);
    assert.ok(ids.includes('schemaAI.setLlmApiKey') && ids.includes('schemaAI.removeLlmApiKey'));
  });
});
