import * as assert from 'assert';
import {
    CredentialStore,
    CredentialValidationError,
    LEGACY_GITHUB_TOKEN_KEY,
    LEGACY_SECTION,
    SECRET_KEYS,
} from '../src/credentialStore';
import { FakeConfiguration, FakeSecretStorage } from './fakes';

function setup(legacy?: { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown }) {
    const secrets = new FakeSecretStorage();
    const config = new FakeConfiguration(legacy ? { [LEGACY_GITHUB_TOKEN_KEY]: legacy } : {});
    const store = new CredentialStore({ secrets }, config);
    return { secrets, config, store };
}

describe('CredentialStore', () => {
    describe('token de GitHub (RF1-RF3)', () => {
        it('RF1: guarda el token en el SecretStorage', async () => {
            const { store, secrets } = setup();
            await store.setGithubToken('ghp_abc');
            assert.strictEqual(secrets.data.get(SECRET_KEYS.githubToken), 'ghp_abc');
        });

        it('RF1: recorta espacios alrededor del token', async () => {
            const { store } = setup();
            await store.setGithubToken('  ghp_abc \n');
            assert.strictEqual(await store.getGithubToken(), 'ghp_abc');
        });

        it('RF1: rechaza tokens vacíos o en blanco sin modificar el almacenamiento', async () => {
            const { store } = setup();
            await store.setGithubToken('ghp_old');
            for (const bad of ['', '   ', '\t\n']) {
                await assert.rejects(store.setGithubToken(bad), CredentialValidationError);
            }
            assert.strictEqual(await store.getGithubToken(), 'ghp_old');
        });

        it('RF1: sobrescribe un token anterior', async () => {
            const { store } = setup();
            await store.setGithubToken('ghp_1');
            await store.setGithubToken('ghp_2');
            assert.strictEqual(await store.getGithubToken(), 'ghp_2');
        });

        it('RF2: devuelve undefined si no hay token', async () => {
            const { store } = setup();
            assert.strictEqual(await store.getGithubToken(), undefined);
        });

        it('RF2: trata un valor vacío en el almacenamiento como ausente', async () => {
            const { store, secrets } = setup();
            secrets.data.set(SECRET_KEYS.githubToken, '  ');
            assert.strictEqual(await store.getGithubToken(), undefined);
        });

        it('RF3: elimina el token', async () => {
            const { store, secrets } = setup();
            await store.setGithubToken('ghp_abc');
            await store.deleteGithubToken();
            assert.strictEqual(await store.getGithubToken(), undefined);
            assert.strictEqual(secrets.data.has(SECRET_KEYS.githubToken), false);
        });

        it('RF3: eliminar sin token guardado no falla', async () => {
            const { store } = setup();
            await store.deleteGithubToken();
            assert.strictEqual(await store.getGithubToken(), undefined);
        });
    });

    describe('API key del LLM (RF4)', () => {
        it('guarda, recupera y elimina la API key', async () => {
            const { store, secrets } = setup();
            assert.strictEqual(await store.getLlmApiKey(), undefined);
            await store.setLlmApiKey('sk-123');
            assert.strictEqual(secrets.data.get(SECRET_KEYS.llmApiKey), 'sk-123');
            assert.strictEqual(await store.getLlmApiKey(), 'sk-123');
            await store.deleteLlmApiKey();
            assert.strictEqual(await store.getLlmApiKey(), undefined);
        });

        it('rechaza API keys vacías', async () => {
            const { store } = setup();
            await assert.rejects(store.setLlmApiKey(' '), CredentialValidationError);
        });

        it('es independiente del token de GitHub', async () => {
            const { store } = setup();
            await store.setGithubToken('ghp_abc');
            await store.setLlmApiKey('sk-123');
            await store.deleteGithubToken();
            assert.strictEqual(await store.getLlmApiKey(), 'sk-123');
            assert.notStrictEqual(SECRET_KEYS.githubToken, SECRET_KEYS.llmApiKey);
        });
    });

    describe('estado de configuración (RF5)', () => {
        it('refleja qué credenciales están configuradas', async () => {
            const { store } = setup();
            assert.deepStrictEqual(await store.getStatus(), { githubToken: false, llmApiKey: false });

            await store.setGithubToken('ghp_abc');
            assert.strictEqual(await store.isConfigured('githubToken'), true);
            assert.strictEqual(await store.isConfigured('llmApiKey'), false);

            await store.setLlmApiKey('sk-123');
            assert.deepStrictEqual(await store.getStatus(), { githubToken: true, llmApiKey: true });

            await store.deleteGithubToken();
            assert.deepStrictEqual(await store.getStatus(), { githubToken: false, llmApiKey: true });
        });
    });

    describe('migración del ajuste heredado (RF6)', () => {
        it('lee el ajuste de la sección schemaAI', async () => {
            const { store, config } = setup();
            await store.initialize();
            assert.deepStrictEqual(config.requestedSections, [LEGACY_SECTION]);
        });

        it('no hace nada si no hay token heredado', async () => {
            const { store, config, secrets } = setup();
            assert.strictEqual(await store.initialize(), 'nothing-to-migrate');
            assert.strictEqual(secrets.data.size, 0);
            assert.strictEqual(config.updates.length, 0);
        });

        it('migra el token global al almacenamiento seguro y borra el ajuste', async () => {
            const { store, config } = setup({ globalValue: ' ghp_legacy ' });
            assert.strictEqual(await store.initialize(), 'migrated');
            assert.strictEqual(await store.getGithubToken(), 'ghp_legacy');
            assert.strictEqual(config.values.get(LEGACY_GITHUB_TOKEN_KEY)?.globalValue, undefined);
            assert.deepStrictEqual(config.updates, [{ section: LEGACY_GITHUB_TOKEN_KEY, value: undefined, target: 1 }]);
        });

        it('prioriza el ámbito más específico y borra todos los ámbitos', async () => {
            const { store, config } = setup({
                globalValue: 'ghp_global',
                workspaceValue: 'ghp_ws',
                workspaceFolderValue: 'ghp_folder',
            });
            assert.strictEqual(await store.initialize(), 'migrated');
            assert.strictEqual(await store.getGithubToken(), 'ghp_folder');
            const v = config.values.get(LEGACY_GITHUB_TOKEN_KEY);
            assert.deepStrictEqual(
                [v?.globalValue, v?.workspaceValue, v?.workspaceFolderValue],
                [undefined, undefined, undefined],
            );
            assert.deepStrictEqual(config.updates.map((u) => u.target).sort(), [1, 2, 3]);
        });

        it('migra el token de workspace si no hay otro', async () => {
            const { store } = setup({ workspaceValue: 'ghp_ws' });
            assert.strictEqual(await store.initialize(), 'migrated');
            assert.strictEqual(await store.getGithubToken(), 'ghp_ws');
        });

        it('no sobrescribe un token ya guardado, pero borra el heredado', async () => {
            const { store, config, secrets } = setup({ globalValue: 'ghp_legacy' });
            secrets.data.set(SECRET_KEYS.githubToken, 'ghp_new');
            assert.strictEqual(await store.initialize(), 'kept-existing');
            assert.strictEqual(await store.getGithubToken(), 'ghp_new');
            assert.strictEqual(config.values.get(LEGACY_GITHUB_TOKEN_KEY)?.globalValue, undefined);
        });

        it('limpia valores heredados vacíos o no textuales sin migrarlos', async () => {
            const { store, config } = setup({ globalValue: '   ', workspaceValue: 42 });
            assert.strictEqual(await store.initialize(), 'nothing-to-migrate');
            assert.strictEqual(await store.getGithubToken(), undefined);
            assert.deepStrictEqual(config.updates.map((u) => u.target).sort(), [1, 2]);
        });

        it('no toca la API key del LLM', async () => {
            const { store } = setup({ globalValue: 'ghp_legacy' });
            await store.setLlmApiKey('sk-123');
            await store.initialize();
            assert.strictEqual(await store.getLlmApiKey(), 'sk-123');
        });

        it('es idempotente', async () => {
            const { store } = setup({ globalValue: 'ghp_legacy' });
            assert.strictEqual(await store.initialize(), 'migrated');
            assert.strictEqual(await store.initialize(), 'nothing-to-migrate');
            assert.strictEqual(await store.getGithubToken(), 'ghp_legacy');
        });

        it('si falla el guardado conserva el ajuste heredado y propaga el error', async () => {
            const { store, config, secrets } = setup({ globalValue: 'ghp_legacy' });
            secrets.failOnStore = true;
            await assert.rejects(store.initialize(), /keychain unavailable/);
            assert.strictEqual(config.values.get(LEGACY_GITHUB_TOKEN_KEY)?.globalValue, 'ghp_legacy');
            assert.strictEqual(config.updates.length, 0);

            secrets.failOnStore = false;
            assert.strictEqual(await store.initialize(), 'migrated');
            assert.strictEqual(await store.getGithubToken(), 'ghp_legacy');
        });

        it('tolera un ámbito no escribible y sigue limpiando los demás', async () => {
            const { store, config } = setup({ globalValue: 'ghp_g', workspaceValue: 'ghp_ws' });
            config.failingTargets.add(2);
            assert.strictEqual(await store.initialize(), 'migrated');
            assert.strictEqual(await store.getGithubToken(), 'ghp_ws');
            const v = config.values.get(LEGACY_GITHUB_TOKEN_KEY);
            assert.strictEqual(v?.globalValue, undefined);
            assert.strictEqual(v?.workspaceValue, 'ghp_ws');
        });
    });
});
