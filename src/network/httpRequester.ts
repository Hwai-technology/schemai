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

export function createNodeHttpRequester(_options: NodeHttpRequesterOptions = {}): HttpRequester {
  return async () => {
    throw new Error('Not implemented');
  };
}
