import 'mocha';
import * as assert from 'assert';
import { removeLlmApiKey, setLlmApiKey } from '../../llm/llmCommands';

function setup(typed: string | undefined) {
  const stored = new Map<string, string>();
  const messages: string[] = [];
  let password: boolean | undefined;
  return {
    stored, messages, usedPassword: () => password,
    deps: {
      window: {
        showInputBox: async (o: { password?: boolean }) => { password = o.password; return typed; },
        showInformationMessage: async (m: string) => { messages.push(m); return undefined; }
      },
      secrets: {
        storeSecret: async (k: string, v: string) => { stored.set(k, v); },
        deleteSecret: async (k: string) => { stored.delete(k); }
      }
    }
  };
}

describe('LLM API key commands (P11)', () => {
  it('stores the key hidden, trimmed and under the key of its provider', async () => {
    const t = setup('  my-key  ');
    assert.strictEqual(await setLlmApiKey('deepseek', t.deps), true);
    assert.deepStrictEqual([...t.stored], [['schemaAI.deepseekApiKey', 'my-key']]);
    assert.strictEqual(t.usedPassword(), true);
    assert.ok(!t.messages.join().includes('my-key'));
  });

  it('stores nothing when the user cancels or leaves it empty', async () => {
    for (const typed of [undefined, '', '   ']) {
      const t = setup(typed);
      assert.strictEqual(await setLlmApiKey('deepseek', t.deps), false);
      assert.strictEqual(t.stored.size, 0);
    }
  });

  it('explains that a local model needs no key', async () => {
    const t = setup('x');
    assert.strictEqual(await setLlmApiKey('local', t.deps), false);
    assert.strictEqual(t.stored.size, 0);
    assert.strictEqual(t.messages.length, 1);
  });

  it('removes only the key of the selected provider', async () => {
    const t = setup(undefined);
    t.stored.set('schemaAI.deepseekApiKey', 'a').set('schemaAI.llmApiKey', 'b');
    await removeLlmApiKey('deepseek', t.deps);
    assert.deepStrictEqual([...t.stored.keys()], ['schemaAI.llmApiKey']);
  });
});
