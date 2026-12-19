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
export const OFFLINE_MESSAGE = 'SchemAI: Could not reach GitHub, the code was NOT checked.';

export function presentAnalysisStatus(
  _outcome: AnalysisOutcome,
  _deps: StatusPresenterDeps,
  _context: StatusContext
): boolean {
  throw new Error('Not implemented');
}
