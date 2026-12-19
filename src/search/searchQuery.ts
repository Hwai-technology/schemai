/**
 * What may be sent to GitHub code search from a pasted fragment.
 *
 * The query leaves the machine, so it is built only from code identifiers:
 * string and template literals, comments, values of `.env`-style lines,
 * assignments to secret-named identifiers and anything shaped like a
 * credential are removed first, and secret-named identifiers are dropped.
 * The similarity score is computed on the full text elsewhere.
 */

/** Identifiers of 3+ characters, as used by the similarity measures. */
const IDENTIFIER_PATTERN = /[A-Za-z_][A-Za-z0-9_]{2,}/g;

/** Identifiers whose name says they hold a secret; they and their values are never sent. */
const SECRET_NAME = /password|passwd|secret|token|apikey|api_key|private/i;

/** Credential formats with a known prefix. */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]+/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]+/g, // GitHub fine-grained tokens
  /\bsk-[A-Za-z0-9_-]+/g, // OpenAI-style keys
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g, // Stripe keys
  /\b(?:AKIA|ASIA)[A-Z0-9]{12,}/g, // AWS access key ids
  /\bxox[a-z]?-[A-Za-z0-9-]+/g, // Slack tokens
  /\bAIza[A-Za-z0-9_-]+/g, // Google API keys
  /\beyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)*/g // JWTs
];

/** Long runs that mix letters and digits (hashes, keys): never identifiers worth searching. */
const LONG_RUN = /[A-Za-z0-9_+/=-]{16,}/g;
const looksRandom = (run: string): boolean => /[A-Za-z]/.test(run) && /[0-9]/.test(run);

/** `KEY=value` (no spaces around `=`, as in `.env` files and shell exports): the value is dropped. */
const ENV_ASSIGNMENT = /^(\s*(?:export\s+)?[A-Z][A-Z0-9_]*)=\S.*$/;

/** An identifier followed by `=` or `:` (not `==`, `=>` or `::`). */
const ASSIGNMENT = /([A-Za-z_$][\w$]*)\s*(?:=(?![=>])|:(?!:))/g;

/** GitHub rejects code search queries longer than this. */
export const MAX_QUERY_LENGTH = 256;
/** Only identifiers at least this long are distinctive enough for the query. */
const MIN_QUERY_TOKEN_LENGTH = 6;
/** The query uses at most this many identifiers (the longest ones). */
const MAX_QUERY_TOKENS = 5;

/** Keeps the line breaks of a removed span, so line-based rules still apply. */
const blankOut = (span: string): string => ' ' + span.replace(/[^\n]/g, '');

/**
 * Removes string and template literals (also triple-quoted ones) and `//`,
 * `/* *\/` and `#` comments. `#` starts a comment at the start of a line or
 * after whitespace, so `this.#field` is kept.
 */
export function stripLiteralsAndComments(code: string): string {
  let out = '';
  let i = 0;
  const n = code.length;

  while (i < n) {
    const c = code[i];
    const next = code[i + 1];

    if (c === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      i = end < 0 ? n : end;
      out += ' ';
      continue;
    }
    if (c === '/' && next === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close < 0 ? n : close + 2;
      out += blankOut(code.slice(i, end));
      i = end;
      continue;
    }
    if (c === '#' && (i === 0 || /\s/.test(code[i - 1]))) {
      const end = code.indexOf('\n', i);
      i = end < 0 ? n : end;
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const triple = c !== '`' && code.startsWith(c.repeat(3), i);
      let end: number;
      if (triple) {
        const close = code.indexOf(c.repeat(3), i + 3);
        end = close < 0 ? n : close + 3;
      } else {
        end = i + 1;
        while (end < n) {
          if (code[end] === '\\') {
            end += 2;
            continue;
          }
          if (code[end] === c) {
            end++;
            break;
          }
          // An unterminated '...' or "..." ends at the line break; template literals span lines.
          if (code[end] === '\n' && c !== '`') {
            break;
          }
          end++;
        }
      }
      out += blankOut(code.slice(i, Math.min(end, n)));
      i = end;
      continue;
    }

    out += c;
    i++;
  }
  return out;
}

/** Cuts a line at the first assignment to a secret-named identifier (`password = ...`, `apiKey: ...`). */
const cutSecretAssignment = (line: string): string => {
  for (const match of line.matchAll(ASSIGNMENT)) {
    if (SECRET_NAME.test(match[1])) {
      return line.slice(0, match.index);
    }
  }
  return line;
};

/** The fragment with everything that could carry a secret removed; only code identifiers remain usable. */
export function sanitizeForSearch(code: string): string {
  let text = stripLiteralsAndComments(code)
    .split('\n')
    .map((line) => line.replace(ENV_ASSIGNMENT, '$1 '))
    .map(cutSecretAssignment)
    .join('\n');

  for (const pattern of CREDENTIAL_PATTERNS) {
    text = text.replace(pattern, ' ');
  }
  return text.replace(LONG_RUN, (run) => (looksRandom(run) ? ' ' : run));
}

/** Identifiers of a sanitised text that may be sent to GitHub, in order of appearance. */
export function searchableIdentifiers(sanitized: string): string[] {
  return (sanitized.match(IDENTIFIER_PATTERN) ?? []).filter((token) => !SECRET_NAME.test(token));
}

/**
 * The GitHub code search query for a fragment: its longest distinctive
 * identifiers, never a literal, comment or secret, and at most
 * MAX_QUERY_LENGTH characters. Empty when none is usable.
 */
export function buildSearchQuery(fragment: string): string {
  const tokens = Array.from(new Set(searchableIdentifiers(sanitizeForSearch(fragment))))
    .filter((token) => token.length >= MIN_QUERY_TOKEN_LENGTH)
    .sort((a, b) => b.length - a.length);

  // Longest identifiers first, while they fit in GitHub's limit; an identifier is never cut.
  const chosen: string[] = [];
  let length = 0;
  for (const token of tokens) {
    if (chosen.length === MAX_QUERY_TOKENS) {
      break;
    }
    const added = chosen.length === 0 ? token.length : token.length + 1;
    if (length + added <= MAX_QUERY_LENGTH) {
      chosen.push(token);
      length += added;
    }
  }
  return chosen.join(' ');
}
