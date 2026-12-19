import * as http from 'http';
import * as https from 'https';

/** Raw HTTP answer: status, lower-case headers and the body as text. */
export interface HttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | undefined>;
  readonly body: string;
}

export interface HttpRequestOptions {
  readonly headers?: Record<string, string>;
}

/**
 * Performs one GET request. Resolves with any HTTP status (including 4xx/5xx)
 * and rejects only when no answer could be obtained (network failure, timeout).
 */
export type HttpRequester = (url: string, options?: HttpRequestOptions) => Promise<HttpResponse>;

export interface NodeHttpRequesterOptions {
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const flattenHeaders = (headers: http.IncomingHttpHeaders): Record<string, string | undefined> => {
  const flat: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(headers)) {
    flat[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return flat;
};

/** Removes the Authorization header (any case) so a token never follows a redirect to another host. */
const withoutAuthorization = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'authorization'));

/** Headers for a redirect (compile-only stub, review A9). */
export const redirectHeaders = (from: URL, to: URL, headers: Record<string, string>): Record<string, string> =>
  to.host === from.host ? headers : withoutAuthorization(headers);

/**
 * Production requester built on Node's http/https modules (no extra
 * dependency, works in every VS Code version this extension supports).
 */
export function createNodeHttpRequester(options: NodeHttpRequesterOptions = {}): HttpRequester {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  const get = (url: URL, headers: Record<string, string>, redirectsLeft: number): Promise<HttpResponse> =>
    new Promise<HttpResponse>((resolve, reject) => {
      const transport = url.protocol === 'http:' ? http : https;
      const request = transport.get(url, { headers }, (response) => {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;

        if (REDIRECT_STATUSES.has(status) && location) {
          response.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`Too many redirects while requesting ${url.origin}${url.pathname}`));
            return;
          }
          const next = new URL(location, url);
          const nextHeaders = next.host === url.host ? headers : withoutAuthorization(headers);
          get(next, nextHeaders, redirectsLeft - 1).then(resolve, reject);
          return;
        }

        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status,
            headers: flattenHeaders(response.headers),
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      });

      request.setTimeout(timeoutMs, () => {
        request.destroy(new Error(`Request timed out after ${timeoutMs} ms`));
      });
      request.on('error', reject);
    });

  return (url, requestOptions) => get(new URL(url), { ...(requestOptions?.headers ?? {}) }, maxRedirects);
}
