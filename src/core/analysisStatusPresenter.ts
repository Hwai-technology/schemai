import type { AnalysisOutcome } from './analysisPipeline';

/** The part of `vscode.window` used to tell the user what happened. */
export interface StatusWindow {
  showWarningMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  showInformationMessage(message: string, ...items: string[]): Thenable<string | undefined>;
}

/** The part of `vscode.commands` used by the "Sign in" button. */
export interface StatusCommands {
  executeCommand(command: string, ...rest: unknown[]): Thenable<unknown>;
}

export interface StatusPresenterDeps {
  readonly window: StatusWindow;
  readonly commands: StatusCommands;
  /** How a retry time is shown; defaults to the local time of day. */
  readonly formatTime?: (date: Date) => string;
}

export interface StatusContext {
  /** True for an analysis the user asked for (command), false for an automatic paste. */
  readonly isManual: boolean;
  readonly minLines: number;
  /** Runs the same analysis again. */
  retry(): void;
}

export const SIGN_IN_ACTION = 'Sign in';
export const RETRY_ACTION = 'Retry';
export const LOGIN_COMMAND = 'schemaAI.login';
export const INSUFFICIENT_CODE_MESSAGE =
  'SchemAI could not check this fragment: not enough distinctive code to search.';
export const QUERY_REJECTED_MESSAGE =
  'SchemAI could not check this fragment: the search query was rejected by GitHub.';
export const OFFLINE_MESSAGE = 'SchemAI: Could not reach GitHub, the code was NOT checked.';

const defaultFormatTime = (date: Date): string =>
  date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/**
 * Tells the user why an analysis produced no result when the code could not
 * be checked, so it never looks like a clean result. Returns true only for an
 * 'ok' outcome, whose findings the caller then reports.
 *
 * The user's answer is handled in the background: the analysis queue is never
 * blocked while a notification stays open.
 */
export function presentAnalysisStatus(
  outcome: AnalysisOutcome,
  deps: StatusPresenterDeps,
  context: StatusContext
): boolean {
  const onChoice = (choice: Thenable<string | undefined>, action: string, run: () => void): void => {
    void Promise.resolve(choice).then(
      (picked) => {
        if (picked === action) {
          run();
        }
      },
      () => undefined
    );
  };

  switch (outcome.status) {
    case 'ok':
      return true;

    case 'too-short':
      if (context.isManual) {
        void deps.window.showInformationMessage(
          `SchemAI: the selection is too short to check (at least ${context.minLines} non-empty lines are needed, see schemaAI.minFragmentLines).`
        );
      }
      return false;

    case 'not-signed-in':
      onChoice(
        deps.window.showWarningMessage(
          'SchemAI: sign in to GitHub to search for the origin of this code. The code was NOT checked.',
          SIGN_IN_ACTION
        ),
        SIGN_IN_ACTION,
        () => void deps.commands.executeCommand(LOGIN_COMMAND)
      );
      return false;

    case 'rate-limited': {
      const when = outcome.retryAt
        ? `after ${(deps.formatTime ?? defaultFormatTime)(outcome.retryAt)}`
        : 'in a few minutes';
      onChoice(
        deps.window.showWarningMessage(
          `SchemAI: GitHub rate limit reached, the code was NOT checked. Try again ${when}.`,
          RETRY_ACTION
        ),
        RETRY_ACTION,
        () => context.retry()
      );
      return false;
    }

    case 'not-checked':
      if (outcome.notCheckedReason === 'query-rejected') {
        void deps.window.showWarningMessage(QUERY_REJECTED_MESSAGE);
      } else if (context.isManual) {
        // Like a too-short paste, an automatic paste without distinctive code is skipped silently.
        void deps.window.showWarningMessage(INSUFFICIENT_CODE_MESSAGE);
      }
      return false;

    case 'offline':
      onChoice(deps.window.showWarningMessage(OFFLINE_MESSAGE, RETRY_ACTION), RETRY_ACTION, () => context.retry());
      return false;
  }
}
