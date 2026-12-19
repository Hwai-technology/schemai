import 'mocha';
import * as assert from 'assert';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { postChat, LLMRequestError } from '../../llm/chatClient';

/** A real local HTTP server, so status codes, sockets and timeouts are the real ones. */
async function withServer(
  handler: http.RequestListener,
  run: (url: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/chat/completions`);
  } finally {
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

const answer = (content: unknown, finish = 'stop') =>
  JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: finish }] });

const kindOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof LLMRequestError, String(error));
    return error.kind;
  }
  return 'resolved';
};

describe('postChat (P11 integration with the HTTP API)', () => {
  const key = 'test-key-value';

  it('sends a valid request and extracts the generated text', async () => {
    let seen: { method?: string; auth?: string; body?: string } = {};
    await withServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen = { method: req.method, auth: req.headers.authorization, body };
        res.end(answer('hello'));
      });
    }, async (url) => {
      assert.strictEqual(await postChat({ url, apiKey: key, body: { model: 'm' }, timeoutMs: 2000 }), 'hello');
    });
    assert.deepStrictEqual(seen, { method: 'POST', auth: `Bearer ${key}`, body: '{"model":"m"}' });
  });

  it('accepts the blank keep-alive lines DeepSeek sends before the answer', async () => {
    await withServer((_req, res) => res.end('\n\n\n' + answer('ok')), async (url) => {
      assert.strictEqual(await postChat({ url, body: {}, timeoutMs: 2000 }), 'ok');
    });
  });

  for (const [status, kind] of [[400, 'bad-request'], [401, 'auth'], [402, 'balance'], [422, 'bad-request'], [429, 'rate-limit'], [500, 'server'], [503, 'server']] as const) {
    it(`reports HTTP ${status} as "${kind}" without the key or the response body`, async () => {
      await withServer((_req, res) => {
        res.statusCode = status;
        res.end(`echo ${key}`);
      }, async (url) => {
        try {
          await postChat({ url, apiKey: key, body: {}, timeoutMs: 2000 });
          assert.fail('should reject');
        } catch (error) {
          assert.ok(error instanceof LLMRequestError, String(error));
          assert.strictEqual(error.kind, kind);
          assert.ok(!error.message.includes(key));
        }
      });
    });
  }

  it('reports empty, cut and unexpected answers', async () => {
    const cases: [string, string][] = [
      [answer('   '), 'empty'], [answer(null), 'empty'], ['{"choices":[]}', 'empty'],
      [answer('{"a":', 'length'), 'truncated'], ['<html>', 'invalid-format'], ['', 'invalid-format'], ['null', 'empty']
    ];
    for (const [body, kind] of cases) {
      await withServer((_req, res) => res.end(body), async (url) => {
        assert.strictEqual(await kindOf(postChat({ url, body: {}, timeoutMs: 2000 })), kind, body);
      });
    }
  });

  it('stops at the deadline even if the server keeps the connection alive', async () => {
    await withServer((_req, res) => {
      const timer = setInterval(() => res.write('\n'), 20);
      res.on('close', () => clearInterval(timer));
    }, async (url) => {
      assert.strictEqual(await kindOf(postChat({ url, body: {}, timeoutMs: 150 })), 'timeout');
    });
  });

  it('reports a service that is not reachable', async () => {
    assert.strictEqual(await kindOf(postChat({ url: 'http://127.0.0.1:1/x', body: {}, timeoutMs: 2000 })), 'network');
  });

  it('never sends a key over plain HTTP to another machine', async () => {
    assert.strictEqual(
      await kindOf(postChat({ url: 'http://example.invalid/x', apiKey: key, body: {}, timeoutMs: 500 })),
      'insecure-endpoint'
    );
  });
});
