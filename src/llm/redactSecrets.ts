const REDACTED = '[REDACTED]';

const SECRET_NAME = '[\\w-]*(?:secret|token|passw(?:or)?d|api[_-]?key|credential|private[_-]?key)[\\w-]*';

/** Formats that identify a credential by themselves. */
const KNOWN_SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g
];

/** `dbPassword = "x"`, `"api_key": 'x'`, `const token: string = "x"`. */
const QUOTED_VALUE = new RegExp(
  `(${SECRET_NAME}["']?(?:\\s*:\\s*[\\w<>|\\[\\]]+)?\\s*[:=]\\s*)(["'\`])(?:\\\\.|(?!\\2)[^\\\\])+\\2`,
  'gi'
);

/** `.env` style: `CLIENT_SECRET=x`. */
const ENV_VALUE = /^(\s*(?:export\s+)?[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|CREDENTIAL)[A-Z0-9_]*\s*=\s*)[^\s"'`]+/gm;

const USER_FOLDER = /([A-Za-z]:\\{1,2}Users\\{1,2}|\/home\/|\/Users\/)[^\\/\s"'`]+/g;

/**
 * Removes credentials and personal data from code before it leaves the computer.
 * It is a safety net based on patterns: it lowers the risk but cannot find every secret.
 */
export function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of KNOWN_SECRETS) {
    result = result.replace(pattern, REDACTED);
  }
  return result
    .replace(QUOTED_VALUE, `$1$2${REDACTED}$2`)
    .replace(ENV_VALUE, `$1${REDACTED}`)
    .replace(USER_FOLDER, `$1${REDACTED}`);
}
