/**
 * Errors raised by the GitHub client so callers can tell "GitHub could not be
 * asked" apart from "GitHub answered with no matches". None of them may ever be
 * turned into an empty result.
 */

/** Response headers, with lower-case names (as Node delivers them). */
export type ResponseHeaders = Record<string, string | undefined>;

/** GitHub refused the request because a rate limit was hit (HTTP 403 or 429). */
export class RateLimitError extends Error {
  public constructor(
    public readonly status: number,
    public readonly headers: ResponseHeaders
  ) {
    super(`GitHub rate limit reached (HTTP ${status}).`);
    this.name = 'RateLimitError';
  }
}

/** GitHub could not be reached at all: DNS, refused connection, timeout, offline. */
export class NetworkError extends Error {
  public constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'NetworkError';
  }
}

/** GitHub rejected the token (HTTP 401): the user must sign in again. */
export class AuthenticationError extends Error {
  public constructor(message = 'GitHub rejected the access token (HTTP 401).') {
    super(message);
    this.name = 'AuthenticationError';
  }
}

/** Any other non-2xx answer (5xx, 422...) or a body that is not the expected JSON. */
export class GitHubApiError extends Error {
  public constructor(public readonly status: number, message?: string) {
    super(message ?? `GitHub API request failed (HTTP ${status}).`);
    this.name = 'GitHubApiError';
  }
}

/** A redirect whose Location cannot be followed (malformed URL or a scheme other than http/https). */
export class InvalidRedirectError extends Error {
  public constructor(public readonly location: string) {
    super(`Invalid redirect location: ${location}`);
    this.name = 'InvalidRedirectError';
  }
}
