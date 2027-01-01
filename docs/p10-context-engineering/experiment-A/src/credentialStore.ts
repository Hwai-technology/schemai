import type * as vscode from 'vscode';

/**
 * Credenciales que gestiona la extensión.
 */
export type CredentialKind = 'githubToken' | 'llmApiKey';

/** Claves bajo las que se guardan las credenciales en el SecretStorage. */
export const SECRET_KEYS: Readonly<Record<CredentialKind, string>> = {
    githubToken: 'schemaAI.githubToken',
    llmApiKey: 'schemaAI.llmApiKey',
};

/** Sección y clave del ajuste heredado (versiones anteriores, texto plano). */
export const LEGACY_SECTION = 'schemaAI';
export const LEGACY_GITHUB_TOKEN_KEY = 'githubToken';

/**
 * Valores numéricos de `vscode.ConfigurationTarget`. No se puede importar el
 * enum en tiempo de ejecución (prohibido importar `vscode` fuera de `import type`),
 * así que se replican aquí con el mismo valor.
 */
const CONFIGURATION_TARGET = {
    Global: 1 as vscode.ConfigurationTarget,
    Workspace: 2 as vscode.ConfigurationTarget,
    WorkspaceFolder: 3 as vscode.ConfigurationTarget,
} as const;

/** Subconjunto de `vscode.SecretStorage` (p. ej. `context.secrets`) que usa el módulo. */
export type SecretStorageLike = Pick<vscode.SecretStorage, 'get' | 'store' | 'delete'>;

/** Subconjunto de `vscode.WorkspaceConfiguration` que usa el módulo. */
export type ConfigurationLike = Pick<vscode.WorkspaceConfiguration, 'inspect' | 'update'>;

/** Subconjunto de `vscode.workspace` necesario para leer la configuración. */
export interface ConfigurationProvider {
    getConfiguration(section: string): ConfigurationLike;
}

/** Subconjunto de `vscode.ExtensionContext` que usa el módulo. */
export interface ExtensionContextLike {
    readonly secrets: SecretStorageLike;
}

/** Resultado de la migración del token heredado (RF6). */
export type MigrationResult =
    /** No había token en la configuración heredada. */
    | 'nothing-to-migrate'
    /** El token heredado se copió al almacenamiento seguro y se borró del ajuste. */
    | 'migrated'
    /** Ya había un token en el almacenamiento seguro; se conserva y se borra el heredado. */
    | 'kept-existing';

export class CredentialValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CredentialValidationError';
    }
}

/**
 * Almacén de credenciales de SchemAI.
 *
 * Guarda el token de GitHub y la API key del proveedor LLM en el almacenamiento
 * cifrado de VS Code (`ExtensionContext.secrets`) y migra el token que versiones
 * anteriores guardaban en texto plano en el ajuste `schemaAI.githubToken`.
 *
 * Todas las dependencias de VS Code se reciben por constructor para poder
 * probar el módulo con objetos falsos fuera de VS Code.
 */
export class CredentialStore {
    private readonly secrets: SecretStorageLike;

    constructor(
        context: ExtensionContextLike,
        private readonly configuration: ConfigurationProvider,
    ) {
        this.secrets = context.secrets;
    }

    /**
     * Inicializa el módulo: migra el token heredado (RF6). Debe llamarse una vez
     * al activar la extensión. Es idempotente.
     */
    async initialize(): Promise<MigrationResult> {
        return this.migrateLegacyGithubToken();
    }

    // ---- Token de GitHub (RF1, RF2, RF3) ----

    /** RF1. Guarda el token de GitHub. */
    setGithubToken(token: string): Promise<void> {
        return this.set('githubToken', token);
    }

    /** RF2. Devuelve el token de GitHub o `undefined` si no hay ninguno. */
    getGithubToken(): Promise<string | undefined> {
        return this.get('githubToken');
    }

    /** RF3. Elimina el token de GitHub (no falla si no existía). */
    deleteGithubToken(): Promise<void> {
        return this.delete('githubToken');
    }

    // ---- API key del LLM (RF4) ----

    setLlmApiKey(apiKey: string): Promise<void> {
        return this.set('llmApiKey', apiKey);
    }

    getLlmApiKey(): Promise<string | undefined> {
        return this.get('llmApiKey');
    }

    deleteLlmApiKey(): Promise<void> {
        return this.delete('llmApiKey');
    }

    // ---- Estado (RF5) ----

    /** RF5. Indica si la credencial indicada está configurada. */
    async isConfigured(kind: CredentialKind): Promise<boolean> {
        return (await this.get(kind)) !== undefined;
    }

    /** RF5. Estado de todas las credenciales. */
    async getStatus(): Promise<Record<CredentialKind, boolean>> {
        const [githubToken, llmApiKey] = await Promise.all([
            this.isConfigured('githubToken'),
            this.isConfigured('llmApiKey'),
        ]);
        return { githubToken, llmApiKey };
    }

    // ---- Operaciones genéricas ----

    async set(kind: CredentialKind, value: string): Promise<void> {
        const normalized = normalize(value);
        if (normalized === undefined) {
            throw new CredentialValidationError(`La credencial "${kind}" no puede estar vacía.`);
        }
        await this.secrets.store(SECRET_KEYS[kind], normalized);
    }

    async get(kind: CredentialKind): Promise<string | undefined> {
        return normalize(await this.secrets.get(SECRET_KEYS[kind]));
    }

    async delete(kind: CredentialKind): Promise<void> {
        await this.secrets.delete(SECRET_KEYS[kind]);
    }

    // ---- Migración (RF6) ----

    /**
     * Migra el token de `schemaAI.githubToken` al almacenamiento seguro.
     *
     * - Si ya hay un token en el almacenamiento seguro, tiene prioridad (es más
     *   reciente) y no se sobrescribe.
     * - El ajuste heredado solo se borra después de guardar con éxito, para no
     *   perder el token si falla el almacenamiento.
     * - Se borra de todos los ámbitos (usuario, workspace y carpeta) para no dejar
     *   el token en texto plano.
     */
    async migrateLegacyGithubToken(): Promise<MigrationResult> {
        const config = this.configuration.getConfiguration(LEGACY_SECTION);
        const inspected = config.inspect<unknown>(LEGACY_GITHUB_TOKEN_KEY);
        if (!inspected) {
            return 'nothing-to-migrate';
        }

        const scopes: Array<{ value: unknown; target: vscode.ConfigurationTarget }> = [
            { value: inspected.workspaceFolderValue, target: CONFIGURATION_TARGET.WorkspaceFolder },
            { value: inspected.workspaceValue, target: CONFIGURATION_TARGET.Workspace },
            { value: inspected.globalValue, target: CONFIGURATION_TARGET.Global },
        ];
        const present = scopes.filter((s) => s.value !== undefined);
        // El ámbito más específico gana, igual que en la configuración efectiva.
        const legacyToken = present
            .map((s) => (typeof s.value === 'string' ? normalize(s.value) : undefined))
            .find((v): v is string => v !== undefined);

        if (legacyToken === undefined) {
            // Valores vacíos o no válidos: se limpian sin migrar nada.
            await this.clearLegacy(config, present.map((s) => s.target));
            return 'nothing-to-migrate';
        }

        let result: MigrationResult;
        if (await this.isConfigured('githubToken')) {
            result = 'kept-existing';
        } else {
            await this.secrets.store(SECRET_KEYS.githubToken, legacyToken);
            result = 'migrated';
        }
        await this.clearLegacy(config, present.map((s) => s.target));
        return result;
    }

    private async clearLegacy(config: ConfigurationLike, targets: vscode.ConfigurationTarget[]): Promise<void> {
        for (const target of targets) {
            try {
                await config.update(LEGACY_GITHUB_TOKEN_KEY, undefined, target);
            } catch {
                // Un ámbito puede no ser escribible (p. ej. sin workspace abierto).
                // El token ya está a salvo; se reintentará en el próximo arranque.
            }
        }
    }
}

function normalize(value: string | undefined): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
