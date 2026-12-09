/**
 * SchemAI credential store.
 *
 * Implements the "Secure Secret Storage" pattern of the security DSM
 * (context/security-dsm.puml) for the two credentials of the extension:
 * the GitHub token and the LLM provider API key.
 *
 *  P1 Credentials are persisted only in VS Code SecretStorage (never in
 *     settings, globalState or workspaceState).
 *  P2 One distinct secret key per credential (PAR1 / PAR2).
 *  P3 Invalid (empty / whitespace-only) values are rejected; values are trimmed.
 *  P4 Credential values never appear in logs, errors or messages.
 *  P5 The legacy plain-text setting (PAR3) is migrated and removed from
 *     user and workspace settings.
 *  P6 Removal is complete and does not affect the other credential.
 *  P7 Fail closed: SecretStorage errors are reported without the value, there
 *     is no fallback storage and the legacy setting is removed only after the
 *     secret has been stored.
 *
 * VS Code is only used through `import type`, so the module runs (and is
 * tested) outside VS Code. All VS Code objects are injected by constructor.
 */
import type * as vscode from 'vscode';

// ------------------------------------------------------------- parameters
/** PAR1: SecretStorage key of the GitHub token. */
export const GITHUB_SECRET_KEY = 'schemaAI.githubToken';
/** PAR2: SecretStorage key of the LLM provider API key. */
export const LLM_SECRET_KEY = 'schemaAI.llmApiKey';
/** PAR3: configuration section and key of the legacy plain-text token. */
export const LEGACY_SECTION = 'schemaAI';
export const LEGACY_SETTING = 'githubToken';

/**
 * Numeric values of `vscode.ConfigurationTarget`. The enum is a runtime value
 * of the `vscode` module, which must not be imported at runtime.
 */
export const ConfigurationTargetValue = {
  Global: 1,
  Workspace: 2,
  WorkspaceFolder: 3,
} as const;

// ------------------------------------------------------------- types
export type CredentialKind = 'github' | 'llm';

const SECRET_KEYS: Readonly<Record<CredentialKind, string>> = Object.freeze({
  github: GITHUB_SECRET_KEY,
  llm: LLM_SECRET_KEY,
});

/** Human readable names, used in logs/errors instead of the value (P4). */
const LABELS: Readonly<Record<CredentialKind, string>> = Object.freeze({
  github: 'GitHub token',
  llm: 'LLM API key',
});

/** Minimal logger (e.g. a VS Code OutputChannel). */
export interface CredentialLogger {
  appendLine(message: string): void;
}

/** Part of the ExtensionContext the store needs: only the secret storage. */
export type SecretContext = Pick<vscode.ExtensionContext, 'secrets'>;

/** Part of WorkspaceConfiguration used for the legacy migration. */
export type LegacyConfiguration = Pick<vscode.WorkspaceConfiguration, 'inspect' | 'update'>;

/** Returns the configuration of section `schemaAI` (vscode.workspace.getConfiguration). */
export type ConfigurationProvider = (section: string) => LegacyConfiguration;

/** Result of the legacy migration (never contains the credential value). */
export type MigrationResult =
  /** No legacy setting was present. */
  | 'nothing-to-migrate'
  /** The legacy token was moved to SecretStorage and removed from settings. */
  | 'migrated'
  /** A secret already existed; it was kept and the legacy setting removed. */
  | 'kept-existing'
  /** The legacy value was invalid (empty); it was only removed from settings. */
  | 'discarded-invalid';

export type CredentialErrorCode = 'invalid-credential' | 'storage-failure' | 'migration-failure';

/**
 * Error raised by the store. Its message never includes a credential value
 * and it deliberately does not keep the underlying error as `cause`, because
 * errors coming from the platform could echo the value (P4, P7).
 */
export class CredentialStoreError extends Error {
  public readonly code: CredentialErrorCode;
  public readonly credential: CredentialKind;

  constructor(code: CredentialErrorCode, credential: CredentialKind, message: string) {
    super(message);
    this.name = 'CredentialStoreError';
    this.code = code;
    this.credential = credential;
    Object.setPrototypeOf(this, CredentialStoreError.prototype);
  }
}

/**
 * Validates and normalises a credential (P3).
 * Returns the trimmed value or throws without including the value.
 */
export function normalizeCredential(kind: CredentialKind, value: unknown): string {
  if (typeof value !== 'string') {
    throw new CredentialStoreError('invalid-credential', kind, `The ${LABELS[kind]} must be a text value.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new CredentialStoreError('invalid-credential', kind, `The ${LABELS[kind]} cannot be empty.`);
  }
  // Tokens and API keys never contain inner whitespace or control characters.
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new CredentialStoreError(
      'invalid-credential',
      kind,
      `The ${LABELS[kind]} contains whitespace or control characters.`,
    );
  }
  return trimmed;
}

// ------------------------------------------------------------- store
export class CredentialStore {
  private readonly secrets: vscode.SecretStorage;

  /**
   * @param context        extension context (only `secrets` is used).
   * @param getConfiguration provider of the `schemaAI` configuration, used
   *                       only to migrate and remove the legacy setting.
   * @param logger         optional log sink; never receives credential values.
   */
  constructor(
    context: SecretContext,
    private readonly getConfiguration: ConfigurationProvider,
    private readonly logger?: CredentialLogger,
  ) {
    this.secrets = context.secrets;
  }

  // ---------------------------------------------------- GitHub token (RF1-RF3)
  /** RF1 */
  public setGitHubToken(token: string): Promise<void> {
    return this.set('github', token);
  }

  /** RF2: returns the token, or `undefined` when there is none. */
  public getGitHubToken(): Promise<string | undefined> {
    return this.get('github');
  }

  /** RF3 */
  public deleteGitHubToken(): Promise<void> {
    return this.delete('github');
  }

  // ---------------------------------------------------- LLM key (RF4)
  public setLlmApiKey(apiKey: string): Promise<void> {
    return this.set('llm', apiKey);
  }

  public getLlmApiKey(): Promise<string | undefined> {
    return this.get('llm');
  }

  public deleteLlmApiKey(): Promise<void> {
    return this.delete('llm');
  }

  // ---------------------------------------------------- RF5
  public async hasGitHubToken(): Promise<boolean> {
    return (await this.get('github')) !== undefined;
  }

  public async hasLlmApiKey(): Promise<boolean> {
    return (await this.get('llm')) !== undefined;
  }

  /** Configuration status of every credential (RF5). */
  public async getStatus(): Promise<Record<CredentialKind, boolean>> {
    const [github, llm] = await Promise.all([this.hasGitHubToken(), this.hasLlmApiKey()]);
    return { github, llm };
  }

  // ---------------------------------------------------- generic operations
  /** Stores a credential under its own key (P1, P2, P3, P7). */
  public async set(kind: CredentialKind, value: string): Promise<void> {
    const normalized = normalizeCredential(kind, value);
    try {
      await this.secrets.store(SECRET_KEYS[kind], normalized);
    } catch {
      // P7: no fallback to settings/state; error without the value.
      this.log(`Failed to store the ${LABELS[kind]} in secret storage.`);
      throw new CredentialStoreError(
        'storage-failure',
        kind,
        `The ${LABELS[kind]} could not be saved in the secure storage.`,
      );
    }
    this.log(`${LABELS[kind]} stored.`);
  }

  /** Reads a credential; `undefined` when not configured (RF2). */
  public async get(kind: CredentialKind): Promise<string | undefined> {
    let value: string | undefined;
    try {
      value = await this.secrets.get(SECRET_KEYS[kind]);
    } catch {
      this.log(`Failed to read the ${LABELS[kind]} from secret storage.`);
      throw new CredentialStoreError(
        'storage-failure',
        kind,
        `The ${LABELS[kind]} could not be read from the secure storage.`,
      );
    }
    if (value === undefined || value.trim().length === 0) {
      return undefined;
    }
    return value;
  }

  /** Removes a credential; the other credential is unaffected (P6). */
  public async delete(kind: CredentialKind): Promise<void> {
    try {
      await this.secrets.delete(SECRET_KEYS[kind]);
    } catch {
      this.log(`Failed to delete the ${LABELS[kind]} from secret storage.`);
      throw new CredentialStoreError(
        'storage-failure',
        kind,
        `The ${LABELS[kind]} could not be removed from the secure storage.`,
      );
    }
    this.log(`${LABELS[kind]} removed.`);
  }

  // ---------------------------------------------------- RF6 migration (P5, P7)
  /**
   * Moves the legacy plain-text token (`schemaAI.githubToken` setting) to
   * SecretStorage and removes it from user, workspace and workspace-folder
   * settings. An already stored secret takes precedence and is kept.
   * If storing the secret fails the legacy setting is kept and an error
   * without the value is thrown.
   */
  public async migrateLegacySettings(): Promise<MigrationResult> {
    const config = this.getConfiguration(LEGACY_SECTION);
    const inspected = config.inspect<unknown>(LEGACY_SETTING);
    if (!inspected) {
      return 'nothing-to-migrate';
    }

    const targets: Array<{ target: number; value: unknown }> = [
      { target: ConfigurationTargetValue.WorkspaceFolder, value: inspected.workspaceFolderValue },
      { target: ConfigurationTargetValue.Workspace, value: inspected.workspaceValue },
      { target: ConfigurationTargetValue.Global, value: inspected.globalValue },
    ].filter((t) => t.value !== undefined);

    if (targets.length === 0) {
      return 'nothing-to-migrate';
    }

    // Most specific valid value wins (same precedence as VS Code settings).
    let legacyValue: string | undefined;
    for (const t of targets) {
      try {
        legacyValue = normalizeCredential('github', t.value);
        break;
      } catch {
        // invalid value in this scope, try the next one
      }
    }

    let result: MigrationResult;
    if (legacyValue === undefined) {
      result = 'discarded-invalid';
    } else {
      let existing: string | undefined;
      try {
        existing = await this.get('github');
      } catch {
        throw this.migrationError();
      }
      if (existing !== undefined) {
        result = 'kept-existing';
      } else {
        try {
          await this.secrets.store(GITHUB_SECRET_KEY, legacyValue);
        } catch {
          // P7: the legacy setting is kept so the user does not lose the token.
          throw this.migrationError();
        }
        result = 'migrated';
      }
    }

    // Remove the plain-text copy from every scope where it is present.
    let removalFailed = false;
    for (const t of targets) {
      try {
        await config.update(LEGACY_SETTING, undefined, t.target as vscode.ConfigurationTarget);
      } catch {
        removalFailed = true;
      }
    }
    if (removalFailed) {
      this.log('Failed to remove the legacy GitHub token setting.');
      throw new CredentialStoreError(
        'migration-failure',
        'github',
        `The legacy setting '${LEGACY_SECTION}.${LEGACY_SETTING}' could not be removed; please delete it manually.`,
      );
    }

    this.log(`Legacy GitHub token setting processed (${result}).`);
    return result;
  }

  // ---------------------------------------------------- helpers
  private migrationError(): CredentialStoreError {
    this.log('Failed to migrate the legacy GitHub token to secret storage.');
    return new CredentialStoreError(
      'migration-failure',
      'github',
      `The GitHub token in '${LEGACY_SECTION}.${LEGACY_SETTING}' could not be moved to the secure storage; the setting was kept.`,
    );
  }

  /** Only fixed, value-free messages reach the logger (P4). */
  private log(message: string): void {
    this.logger?.appendLine(`[SchemAI credentials] ${message}`);
  }
}

/**
 * Creates the store and runs the legacy migration (RF6). Intended to be
 * called from `activate`. Migration failures are reported through `notify`
 * with a value-free message and do not prevent activation.
 */
export async function initCredentialStore(
  context: SecretContext,
  getConfiguration: ConfigurationProvider,
  logger?: CredentialLogger,
  notify?: (message: string) => void,
): Promise<CredentialStore> {
  const store = new CredentialStore(context, getConfiguration, logger);
  try {
    await store.migrateLegacySettings();
  } catch (err) {
    const message =
      err instanceof CredentialStoreError ? err.message : 'The legacy GitHub token could not be migrated.';
    notify?.(message);
  }
  return store;
}
