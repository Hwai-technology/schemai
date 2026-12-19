import 'mocha';
import * as assert from 'assert';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { createNodeHttpRequester } from '../../network/httpRequester';

/**
 * The production requester is exercised against a local HTTP server on
 * 127.0.0.1 only: these tests never reach the internet.
 */
interface LocalServer {
  readonly port: number;
  readonly requests: http.IncomingMessage[];
  close(): Promise<void>;
}

const startServer = (handler: http.RequestListener): Promise<LocalServer> =>
  new Promise((resolve) => {
    const requests: http.IncomingMessage[] = [];
    const sockets = new Set<import('net').Socket>();
    const server = http.createServer((req, res) => {
      requests.push(req);
      handler(req, res);
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        requests,
        close: () =>
          new Promise<void>((done) => {
            sockets.forEach((socket) => socket.destroy());
            server.close(() => done());
          })
      });
    });
  });

describe('createNodeHttpRequester (HU-07 pipeline)', () => {
  it('returns the status, lower-case headers and body, and sends the request headers', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(403, { 'X-RateLimit-Remaining': '0', 'Content-Type': 'application/json' });
      res.end('{"message":"rate limited"}');
    });
    try {
      const request = createNodeHttpRequester();
      const response = await request(`http://127.0.0.1:${server.port}/search/code?q=a`, {
        headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer secret' }
      });

      assert.strictEqual(response.status, 403, 'non-2xx answers resolve, they do not reject');
      assert.strictEqual(response.headers['x-ratelimit-remaining'], '0');
      assert.strictEqual(response.body, '{"message":"rate limited"}');
      assert.strictEqual(server.requests[0].url, '/search/code?q=a');
      assert.strictEqual(server.requests[0].headers.accept, 'application/vnd.github+json');
      assert.strictEqual(server.requests[0].headers.authorization, 'Bearer secret');
    } finally {
      await server.close();
    }
  });

  it('decodes a UTF-8 body split over several chunks', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200);
      const bytes = Buffer.from('// © 2024 Ñandú — licencia', 'utf8');
      res.write(bytes.subarray(0, 5));
      res.end(bytes.subarray(5));
    });
    try {
      const response = await createNodeHttpRequester()(`http://127.0.0.1:${server.port}/raw`);
      assert.strictEqual(response.body, '// © 2024 Ñandú — licencia');
    } finally {
      await server.close();
    }
  });

  it('follows a redirect on the same host and keeps the Authorization header', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/old') {
        res.writeHead(301, { Location: '/new' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('moved content');
    });
    try {
      const response = await createNodeHttpRequester()(`http://127.0.0.1:${server.port}/old`, {
        headers: { Authorization: 'Bearer secret' }
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.body, 'moved content');
      assert.strictEqual(server.requests[1].headers.authorization, 'Bearer secret');
    } finally {
      await server.close();
    }
  });

  it('drops the Authorization header when a redirect goes to another host', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/old') {
        // Same server reached through another host name: the token must not follow.
        res.writeHead(302, { Location: `http://localhost:${(req.socket.localPort ?? 0)}/elsewhere` });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('elsewhere');
    });
    try {
      await createNodeHttpRequester()(`http://127.0.0.1:${server.port}/old`, {
        headers: { Authorization: 'Bearer secret', Accept: 'text/plain' }
      });
      assert.strictEqual(server.requests.length, 2);
      assert.strictEqual(server.requests[1].headers.authorization, undefined);
      assert.strictEqual(server.requests[1].headers.accept, 'text/plain');
    } finally {
      await server.close();
    }
  });

  it('rejects when the server cannot be reached', async () => {
    const server = await startServer((_req, res) => res.end());
    const port = server.port;
    await server.close();

    await assert.rejects(createNodeHttpRequester()(`http://127.0.0.1:${port}/`));
  });

  it('rejects when the server does not answer before the timeout', async () => {
    const server = await startServer(() => {
      // never answers
    });
    try {
      await assert.rejects(createNodeHttpRequester({ timeoutMs: 50 })(`http://127.0.0.1:${server.port}/slow`), /timed out/i);
    } finally {
      await server.close();
    }
  });

  it('rejects after too many redirects', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(302, { Location: '/loop' });
      res.end();
    });
    try {
      await assert.rejects(createNodeHttpRequester({ maxRedirects: 2 })(`http://127.0.0.1:${server.port}/loop`), /redirect/i);
    } finally {
      await server.close();
    }
  });
});
