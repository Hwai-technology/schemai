/**
 * Test doubles for the VS Code APIs used by the credential store.
 * They record every write so tests can verify that credentials never reach
 * settings, globalState or workspaceState.
 */
import type * as vscode from 'vscode';
import { ConfigurationProvider, CredentialLogger, LegacyConfiguration } from '../src/credentialStore';

export class FakeSecretStorage {
  public readonly data = new Map<string, string>();
  public failStore = false;
  public failGet = false;
  public failDelete = false;
  public readonly calls: string[] = [];

  async get(key: string): Promise<string | undefined> {
    this.calls.push(`get:${key}`);
    if (this.failGet) {
      throw new Error('keychain unavailable');
    }
    return this.data.get(key);
  }

  async store(key: string, value: string): Promise<void> {
    this.calls.push(`store:${key}`);
    if (this.failStore) {
      // Simulates a platform error that echoes the value.
      throw new Error(`keychain write failed for value ${value}`);
    }
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.calls.push(`delete:${key}`);
    if (this.failDelete) {
      throw new Error('keychain unavailable');
    }
    this.data.delete(key);
  }

  onDidChange: vscode.Event<vscode.SecretStorageChangeEvent> = () => ({ dispose: () => undefined });
}

/** Memento that records any write. */
export class FakeMemento {
  public readonly updates: Array<{ key: string; value: unknown }> = [];
  private readonly store = new Map<string, unknown>();

  keys(): readonly string[] {
    return [...this.store.keys()];
  }

  get<T>(key: string, defaultValue?: T): T | undefined {
    return (this.store.has(key) ? this.store.get(key) : defaultValue) as T | undefined;
  }

  async update(key: string, value: unknown): Promise<void> {
    this.updates.push({ key, value });
    this.store.set(key, value);
  }

  setKeysForSync(): void {
    /* no-op */
  }
}

export interface FakeContext {
  secrets: vscode.SecretStorage;
  globalState: FakeMemento;
  workspaceState: FakeMemento;
  fakeSecrets: FakeSecretStorage;
}

export function createContext(): FakeContext {
  const fakeSecrets = new FakeSecretStorage();
  return {
    secrets: fakeSecrets as unknown as vscode.SecretStorage,
    globalState: new FakeMemento(),
    workspaceState: new FakeMemento(),
    fakeSecrets,
  };
}

/** Fake settings with user (1), workspace (2) and workspace-folder (3) scopes. */
export class FakeConfiguration implements LegacyConfiguration {
  /** values[section.key][target] */
  public readonly values = new Map<string, Map<number, unknown>>();
  public readonly updates: Array<{ key: string; value: unknown; target: number }> = [];
  public failUpdate = false;

  setValue(fullKey: string, target: number, value: unknown): void {
    let scopes = this.values.get(fullKey);
    if (!scopes) {
      scopes = new Map();
      this.values.set(fullKey, scopes);
    }
    scopes.set(target, value);
  }

  getValue(fullKey: string, target: number): unknown {
    return this.values.get(fullKey)?.get(target);
  }

  constructor(private readonly section: string) {}

  inspect<T>(key: string): {
    key: string;
    globalValue?: T;
    workspaceValue?: T;
    workspaceFolderValue?: T;
  } {
    const scopes = this.values.get(`${this.section}.${key}`);
    return {
      key: `${this.section}.${key}`,
      globalValue: scopes?.get(1) as T | undefined,
      workspaceValue: scopes?.get(2) as T | undefined,
      workspaceFolderValue: scopes?.get(3) as T | undefined,
    };
  }

  async update(
    key: string,
    value: unknown,
    target?: vscode.ConfigurationTarget | boolean | null,
  ): Promise<void> {
    const t = typeof target === 'number' ? target : 1;
    this.updates.push({ key: `${this.section}.${key}`, value, target: t });
    if (this.failUpdate) {
      throw new Error('cannot write settings');
    }
    const fullKey = `${this.section}.${key}`;
    if (value === undefined) {
      this.values.get(fullKey)?.delete(t);
    } else {
      this.setValue(fullKey, t, value);
    }
  }
}

export interface FakeSettings {
  provider: ConfigurationProvider;
  configs: Map<string, FakeConfiguration>;
  /** All updates on every section. */
  allUpdates(): Array<{ key: string; value: unknown; target: number }>;
  config(section: string): FakeConfiguration;
}

export function createSettings(): FakeSettings {
  const configs = new Map<string, FakeConfiguration>();
  const config = (section: string): FakeConfiguration => {
    let c = configs.get(section);
    if (!c) {
      c = new FakeConfiguration(section);
      configs.set(section, c);
    }
    return c;
  };
  return {
    provider: (section: string) => config(section),
    configs,
    config,
    allUpdates: () => [...configs.values()].flatMap((c) => c.updates),
  };
}

export class FakeOutputChannel implements CredentialLogger {
  public readonly lines: string[] = [];
  appendLine(message: string): void {
    this.lines.push(message);
  }
}

/** Captures console output while `fn` runs. */
export async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result?: T; error?: unknown; output: string[] }> {
  const output: string[] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
  const originals = methods.map((m) => console[m]);
  methods.forEach((m) => {
    console[m] = (...args: unknown[]) => {
      output.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ''}` : String(a))).join(' '));
    };
  });
  try {
    const result = await fn();
    return { result, output };
  } catch (error) {
    return { error, output };
  } finally {
    methods.forEach((m, i) => {
      console[m] = originals[i];
    });
  }
}
