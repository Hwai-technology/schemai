import type * as vscode from 'vscode';
import type { ConfigurationLike, ConfigurationProvider, SecretStorageLike } from '../src/credentialStore';

/** SecretStorage en memoria. Puede configurarse para fallar al guardar. */
export class FakeSecretStorage implements SecretStorageLike {
    readonly data = new Map<string, string>();
    failOnStore = false;

    async get(key: string): Promise<string | undefined> {
        return this.data.get(key);
    }

    async store(key: string, value: string): Promise<void> {
        if (this.failOnStore) {
            throw new Error('keychain unavailable');
        }
        this.data.set(key, value);
    }

    async delete(key: string): Promise<void> {
        this.data.delete(key);
    }
}

type ScopeValues = { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown };

/** Configuración falsa con valores por ámbito, al estilo de `WorkspaceConfiguration`. */
export class FakeConfiguration implements ConfigurationLike, ConfigurationProvider {
    readonly values = new Map<string, ScopeValues>();
    readonly updates: Array<{ section: string; value: unknown; target: unknown }> = [];
    readonly requestedSections: string[] = [];
    failingTargets = new Set<number>();

    constructor(initial: Record<string, ScopeValues> = {}) {
        for (const [k, v] of Object.entries(initial)) {
            this.values.set(k, { ...v });
        }
    }

    getConfiguration(section: string): ConfigurationLike {
        this.requestedSections.push(section);
        return this;
    }

    inspect<T>(section: string): { key: string; globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T } | undefined {
        const v = this.values.get(section) ?? {};
        return {
            key: section,
            globalValue: v.globalValue as T | undefined,
            workspaceValue: v.workspaceValue as T | undefined,
            workspaceFolderValue: v.workspaceFolderValue as T | undefined,
        };
    }

    async update(section: string, value: unknown, target?: vscode.ConfigurationTarget | boolean | null): Promise<void> {
        this.updates.push({ section, value, target });
        if (typeof target === 'number' && this.failingTargets.has(target)) {
            throw new Error('target not writable');
        }
        const v = this.values.get(section) ?? {};
        const field = target === 3 ? 'workspaceFolderValue' : target === 2 ? 'workspaceValue' : 'globalValue';
        v[field] = value;
        this.values.set(section, v);
    }
}
