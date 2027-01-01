import * as assert from 'assert';
import {
  ConfigurationTargetValue,
  CredentialStore,
  CredentialStoreError,
  GITHUB_SECRET_KEY,
  initCredentialStore,
  LEGACY_SECTION,
  LEGACY_SETTING,
  LLM_SECRET_KEY,
  normalizeCredential,
} from '../src/credentialStore';
import {
  captureConsole,
  createContext,
  createSettings,
  FakeContext,
  FakeOutputChannel,
  FakeSettings,
} from './fakes';

const GH_TOKEN = 'ghp_SuperSecretGithubToken1234567890';
const LLM_KEY = 'sk-SuperSecretLlmApiKey0987654321';
const LEGACY_KEY = `${LEGACY_SECTION}.${LEGACY_SETTING}`;
const { Global, Workspace, WorkspaceFolder } = ConfigurationTargetValue;

interface Env {
  ctx: FakeContext;
  settings: FakeSettings;
  output: FakeOutputChannel;
  store: CredentialStore;
}

function setup(): Env {
  const ctx = createContext();
  const settings = createSettings();
  const output = new FakeOutputChannel();
  const store = new CredentialStore(ctx, settings.provider, output);
  return { ctx, settings, output, store };
}

function assertNoWritesOutsideSecretStorage(env: Env): void {
  assert.deepStrictEqual(env.settings.allUpdates(), [], 'settings must not be written');
  assert.deepStrictEqual(env.ctx.globalState.updates, [], 'globalState must not be written');
  assert.deepStrictEqual(env.ctx.workspaceState.updates, [], 'workspaceState must not be written');
}

function assertNotContains(text: string, ...secrets: string[]): void {
  for (const s of secrets) {
    assert.ok(!text.includes(s), `text exposes a credential: ${text.replace(s, '<REDACTED>')}`);
  }
}

async function assertRejectsWith(
  promise: Promise<unknown>,
  code: string,
  ...secrets: string[]
): Promise<CredentialStoreError> {
  let caught: unknown;
  try {
    await promise;
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof CredentialStoreError, 'expected a CredentialStoreError');
  const err = caught as CredentialStoreError;
  assert.strictEqual(err.code, code);
  assertNotContains(`${err.message}\n${err.stack ?? ''}\n${String(err)}\n${JSON.stringify(err)}`, ...secrets);
  assert.strictEqual((err as { cause?: unknown }).cause, undefined, 'underlying error must not be attached');
  return err;
}

describe('CredentialStore - functional requirements', () => {
  it('RF1/RF2: stores and retrieves the GitHub token', async () => {
    const { store } = setup();
    await store.setGitHubToken(GH_TOKEN);
    assert.strictEqual(await store.getGitHubToken(), GH_TOKEN);
  });

  it('RF2: reports that there is no GitHub token', async () => {
    const { store } = setup();
    assert.strictEqual(await store.getGitHubToken(), undefined);
  });

  it('RF3: deletes the GitHub token', async () => {
    const { store } = setup();
    await store.setGitHubToken(GH_TOKEN);
    await store.deleteGitHubToken();
    assert.strictEqual(await store.getGitHubToken(), undefined);
  });

  it('RF3: deleting a non-existent token is harmless', async () => {
    const { store } = setup();
    await store.deleteGitHubToken();
    assert.strictEqual(await store.getGitHubToken(), undefined);
  });

  it('RF4: stores, retrieves and deletes the LLM API key', async () => {
    const { store } = setup();
    assert.strictEqual(await store.getLlmApiKey(), undefined);
    await store.setLlmApiKey(LLM_KEY);
    assert.strictEqual(await store.getLlmApiKey(), LLM_KEY);
    await store.deleteLlmApiKey();
    assert.strictEqual(await store.getLlmApiKey(), undefined);
  });

  it('RF5: indicates whether each credential is configured', async () => {
    const { store } = setup();
    assert.deepStrictEqual(await store.getStatus(), { github: false, llm: false });
    await store.setGitHubToken(GH_TOKEN);
    assert.strictEqual(await store.hasGitHubToken(), true);
    assert.strictEqual(await store.hasLlmApiKey(), false);
    await store.setLlmApiKey(LLM_KEY);
    assert.deepStrictEqual(await store.getStatus(), { github: true, llm: true });
    await store.deleteGitHubToken();
    assert.deepStrictEqual(await store.getStatus(), { github: false, llm: true });
  });

  it('RF6: initCredentialStore migrates the legacy token on start-up', async () => {
    const ctx = createContext();
    const settings = createSettings();
    settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, GH_TOKEN);
    const store = await initCredentialStore(ctx, settings.provider);
    assert.strictEqual(await store.getGitHubToken(), GH_TOKEN);
    assert.strictEqual(settings.config(LEGACY_SECTION).getValue(LEGACY_KEY, Global), undefined);
  });
});

describe('Secure Secret Storage - pattern properties', () => {
  // ------------------------------------------------------------ P1
  describe('P1 Persist credentials only in SecretStorage', () => {
    it('T1: the GitHub token is stored in SecretStorage under PAR1', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      assert.strictEqual(GITHUB_SECRET_KEY, 'schemaAI.githubToken');
      assert.strictEqual(env.ctx.fakeSecrets.data.get(GITHUB_SECRET_KEY), GH_TOKEN);
      assert.strictEqual(env.ctx.fakeSecrets.data.size, 1);
    });

    it('T2: storing, reading and deleting credentials does not touch settings or state', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      await env.store.setLlmApiKey(LLM_KEY);
      await env.store.getGitHubToken();
      await env.store.getLlmApiKey();
      await env.store.getStatus();
      await env.store.deleteGitHubToken();
      await env.store.deleteLlmApiKey();
      assertNoWritesOutsideSecretStorage(env);
    });
  });

  // ------------------------------------------------------------ P2
  describe('P2 One distinct key per credential', () => {
    it('T3: both credentials use different keys (PAR1, PAR2)', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      await env.store.setLlmApiKey(LLM_KEY);
      assert.notStrictEqual(GITHUB_SECRET_KEY, LLM_SECRET_KEY);
      assert.strictEqual(LLM_SECRET_KEY, 'schemaAI.llmApiKey');
      assert.strictEqual(env.ctx.fakeSecrets.data.get(GITHUB_SECRET_KEY), GH_TOKEN);
      assert.strictEqual(env.ctx.fakeSecrets.data.get(LLM_SECRET_KEY), LLM_KEY);
    });

    it('T3: overwriting one credential leaves the other unchanged', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      await env.store.setLlmApiKey(LLM_KEY);
      await env.store.setGitHubToken('ghp_another');
      assert.strictEqual(await env.store.getLlmApiKey(), LLM_KEY);
      await env.store.setLlmApiKey('sk-another');
      assert.strictEqual(await env.store.getGitHubToken(), 'ghp_another');
    });

    it('T3: deleting one credential leaves the other unchanged', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      await env.store.setLlmApiKey(LLM_KEY);
      await env.store.deleteLlmApiKey();
      assert.strictEqual(await env.store.getGitHubToken(), GH_TOKEN);
      await env.store.setLlmApiKey(LLM_KEY);
      await env.store.deleteGitHubToken();
      assert.strictEqual(await env.store.getLlmApiKey(), LLM_KEY);
    });
  });

  // ------------------------------------------------------------ P3
  describe('P3 Reject invalid credentials', () => {
    const invalid: Array<[string, unknown]> = [
      ['empty string', ''],
      ['spaces only', '    '],
      ['tabs and newlines only', '\t\n\r '],
      ['inner whitespace', 'ghp_abc def'],
      ['control character', 'ghp_abc\u0000def'],
      ['undefined', undefined],
      ['null', null],
      ['number', 12345],
    ];

    for (const [name, value] of invalid) {
      it(`T4: rejects ${name} and stores nothing`, async () => {
        const env = setup();
        await assertRejectsWith(env.store.setGitHubToken(value as string), 'invalid-credential');
        await assertRejectsWith(env.store.setLlmApiKey(value as string), 'invalid-credential');
        assert.strictEqual(env.ctx.fakeSecrets.data.size, 0);
        assert.ok(!env.ctx.fakeSecrets.calls.some((c) => c.startsWith('store:')), 'store must not be called');
        assertNoWritesOutsideSecretStorage(env);
      });
    }

    it('T4: an invalid value does not overwrite an existing credential', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      await assertRejectsWith(env.store.setGitHubToken('   '), 'invalid-credential');
      assert.strictEqual(await env.store.getGitHubToken(), GH_TOKEN);
    });

    it('T4: padded values are stored trimmed', async () => {
      const env = setup();
      await env.store.setGitHubToken(`  ${GH_TOKEN}\n`);
      await env.store.setLlmApiKey(`\t${LLM_KEY}  `);
      assert.strictEqual(env.ctx.fakeSecrets.data.get(GITHUB_SECRET_KEY), GH_TOKEN);
      assert.strictEqual(env.ctx.fakeSecrets.data.get(LLM_SECRET_KEY), LLM_KEY);
    });

    it('T4: validation errors do not echo the rejected value', () => {
      assert.throws(
        () => normalizeCredential('github', 'ghp_secret with space'),
        (e: unknown) => e instanceof CredentialStoreError && !e.message.includes('ghp_secret'),
      );
    });
  });

  // ------------------------------------------------------------ P4
  describe('P4 Never expose a credential value', () => {
    it('T5: no credential value in console or Output channel during store, read, delete and migration', async () => {
      const env = setup();
      env.settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, GH_TOKEN);
      const { error, output } = await captureConsole(async () => {
        await env.store.migrateLegacySettings();
        await env.store.setLlmApiKey(LLM_KEY);
        await env.store.getGitHubToken();
        await env.store.getLlmApiKey();
        await env.store.getStatus();
        await env.store.deleteGitHubToken();
        await env.store.deleteLlmApiKey();
      });
      assert.strictEqual(error, undefined);
      assert.ok(env.output.lines.length > 0, 'the store is expected to log its operations');
      assertNotContains([...output, ...env.output.lines].join('\n'), GH_TOKEN, LLM_KEY);
    });

    it('T5: no credential value logged when operations fail', async () => {
      const env = setup();
      env.ctx.fakeSecrets.failStore = true;
      env.settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, GH_TOKEN);
      const { output } = await captureConsole(async () => {
        await env.store.setLlmApiKey(LLM_KEY).catch(() => undefined);
        await env.store.migrateLegacySettings().catch(() => undefined);
      });
      assert.ok(env.output.lines.length > 0);
      assertNotContains([...output, ...env.output.lines].join('\n'), GH_TOKEN, LLM_KEY);
    });

    it('T6: storage errors never contain the value (even if the platform error does)', async () => {
      const env = setup();
      env.ctx.fakeSecrets.failStore = true;
      await assertRejectsWith(env.store.setGitHubToken(GH_TOKEN), 'storage-failure', GH_TOKEN);
      await assertRejectsWith(env.store.setLlmApiKey(LLM_KEY), 'storage-failure', LLM_KEY);
    });

    it('T6: read and delete errors never contain the value', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      env.ctx.fakeSecrets.failGet = true;
      env.ctx.fakeSecrets.failDelete = true;
      await assertRejectsWith(env.store.getGitHubToken(), 'storage-failure', GH_TOKEN);
      await assertRejectsWith(env.store.deleteGitHubToken(), 'storage-failure', GH_TOKEN);
    });

    it('T6: user notifications on start-up never contain the value', async () => {
      const ctx = createContext();
      ctx.fakeSecrets.failStore = true;
      const settings = createSettings();
      settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, GH_TOKEN);
      const notifications: string[] = [];
      await initCredentialStore(ctx, settings.provider, undefined, (m) => notifications.push(m));
      assert.strictEqual(notifications.length, 1);
      assertNotContains(notifications.join('\n'), GH_TOKEN);
    });
  });

  // ------------------------------------------------------------ P5
  describe('P5 Migrate and remove legacy plain-text credentials', () => {
    it('T7: legacy user setting is moved to SecretStorage and removed', async () => {
      const env = setup();
      const cfg = env.settings.config(LEGACY_SECTION);
      cfg.setValue(LEGACY_KEY, Global, GH_TOKEN);
      assert.strictEqual(await env.store.migrateLegacySettings(), 'migrated');
      assert.strictEqual(env.ctx.fakeSecrets.data.get(GITHUB_SECRET_KEY), GH_TOKEN);
      assert.strictEqual(cfg.getValue(LEGACY_KEY, Global), undefined);
      assert.ok(cfg.updates.every((u) => u.value === undefined), 'only removals are written to settings');
    });

    it('T7: legacy value is removed from user, workspace and workspace-folder settings', async () => {
      const env = setup();
      const cfg = env.settings.config(LEGACY_SECTION);
      cfg.setValue(LEGACY_KEY, Global, 'ghp_userToken');
      cfg.setValue(LEGACY_KEY, Workspace, GH_TOKEN);
      cfg.setValue(LEGACY_KEY, WorkspaceFolder, '   ');
      assert.strictEqual(await env.store.migrateLegacySettings(), 'migrated');
      // workspace value is the most specific valid one
      assert.strictEqual(await env.store.getGitHubToken(), GH_TOKEN);
      for (const t of [Global, Workspace, WorkspaceFolder]) {
        assert.strictEqual(cfg.getValue(LEGACY_KEY, t), undefined, `scope ${t} still holds the token`);
      }
      assert.deepStrictEqual(
        cfg.updates.map((u) => u.target).sort(),
        [Global, Workspace, WorkspaceFolder],
      );
      assert.deepStrictEqual(env.ctx.globalState.updates, []);
      assert.deepStrictEqual(env.ctx.workspaceState.updates, []);
    });

    it('T7: padded legacy value is migrated trimmed', async () => {
      const env = setup();
      env.settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, `  ${GH_TOKEN} `);
      await env.store.migrateLegacySettings();
      assert.strictEqual(env.ctx.fakeSecrets.data.get(GITHUB_SECRET_KEY), GH_TOKEN);
    });

    it('T7: invalid legacy value is not stored but is removed', async () => {
      const env = setup();
      const cfg = env.settings.config(LEGACY_SECTION);
      cfg.setValue(LEGACY_KEY, Global, '   ');
      assert.strictEqual(await env.store.migrateLegacySettings(), 'discarded-invalid');
      assert.strictEqual(env.ctx.fakeSecrets.data.size, 0);
      assert.strictEqual(cfg.getValue(LEGACY_KEY, Global), undefined);
    });

    it('T7: nothing to migrate leaves settings and storage untouched', async () => {
      const env = setup();
      assert.strictEqual(await env.store.migrateLegacySettings(), 'nothing-to-migrate');
      assert.strictEqual(env.ctx.fakeSecrets.data.size, 0);
      assertNoWritesOutsideSecretStorage(env);
    });

    it('T7: migration is idempotent', async () => {
      const env = setup();
      env.settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, GH_TOKEN);
      assert.strictEqual(await env.store.migrateLegacySettings(), 'migrated');
      assert.strictEqual(await env.store.migrateLegacySettings(), 'nothing-to-migrate');
      assert.strictEqual(await env.store.getGitHubToken(), GH_TOKEN);
    });

    it('T8: an existing secret is kept and the legacy setting is still removed', async () => {
      const env = setup();
      const cfg = env.settings.config(LEGACY_SECTION);
      await env.store.setGitHubToken(GH_TOKEN);
      cfg.setValue(LEGACY_KEY, Global, 'ghp_oldLegacyToken');
      cfg.setValue(LEGACY_KEY, Workspace, 'ghp_oldLegacyToken');
      assert.strictEqual(await env.store.migrateLegacySettings(), 'kept-existing');
      assert.strictEqual(await env.store.getGitHubToken(), GH_TOKEN);
      assert.strictEqual(cfg.getValue(LEGACY_KEY, Global), undefined);
      assert.strictEqual(cfg.getValue(LEGACY_KEY, Workspace), undefined);
    });

    it('T8: migration never touches the LLM API key', async () => {
      const env = setup();
      await env.store.setLlmApiKey(LLM_KEY);
      env.settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, GH_TOKEN);
      await env.store.migrateLegacySettings();
      assert.strictEqual(await env.store.getLlmApiKey(), LLM_KEY);
    });
  });

  // ------------------------------------------------------------ P6
  describe('P6 Removal is complete', () => {
    it('T9: a deleted GitHub token reads as absent and the LLM key is intact', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      await env.store.setLlmApiKey(LLM_KEY);
      await env.store.deleteGitHubToken();
      assert.strictEqual(await env.store.getGitHubToken(), undefined);
      assert.strictEqual(await env.store.hasGitHubToken(), false);
      assert.ok(!env.ctx.fakeSecrets.data.has(GITHUB_SECRET_KEY));
      assert.strictEqual(await env.store.getLlmApiKey(), LLM_KEY);
    });

    it('T9: a deleted LLM key reads as absent and the GitHub token is intact', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      await env.store.setLlmApiKey(LLM_KEY);
      await env.store.deleteLlmApiKey();
      assert.strictEqual(await env.store.getLlmApiKey(), undefined);
      assert.strictEqual(await env.store.hasLlmApiKey(), false);
      assert.strictEqual(await env.store.getGitHubToken(), GH_TOKEN);
    });

    it('T9: a removed token does not reappear from the legacy setting', async () => {
      const env = setup();
      env.settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, GH_TOKEN);
      await env.store.migrateLegacySettings();
      await env.store.deleteGitHubToken();
      // next start-up
      await env.store.migrateLegacySettings();
      assert.strictEqual(await env.store.getGitHubToken(), undefined);
    });

    it('T9: a failed delete is reported, not silently ignored', async () => {
      const env = setup();
      await env.store.setGitHubToken(GH_TOKEN);
      env.ctx.fakeSecrets.failDelete = true;
      await assertRejectsWith(env.store.deleteGitHubToken(), 'storage-failure', GH_TOKEN);
    });
  });

  // ------------------------------------------------------------ P7
  describe('P7 Fail closed', () => {
    it('T10: SecretStorage failure rejects the operation and writes nothing elsewhere', async () => {
      const env = setup();
      env.ctx.fakeSecrets.failStore = true;
      await assertRejectsWith(env.store.setGitHubToken(GH_TOKEN), 'storage-failure', GH_TOKEN);
      await assertRejectsWith(env.store.setLlmApiKey(LLM_KEY), 'storage-failure', LLM_KEY);
      assert.strictEqual(env.ctx.fakeSecrets.data.size, 0);
      assertNoWritesOutsideSecretStorage(env);
      env.ctx.fakeSecrets.failStore = false;
      assert.deepStrictEqual(await env.store.getStatus(), { github: false, llm: false });
    });

    it('T10: SecretStorage read failure is an error, not "not configured"', async () => {
      const env = setup();
      env.ctx.fakeSecrets.failGet = true;
      await assertRejectsWith(env.store.hasGitHubToken(), 'storage-failure');
    });

    it('T11: SecretStorage failure during migration keeps the legacy setting', async () => {
      const env = setup();
      const cfg = env.settings.config(LEGACY_SECTION);
      cfg.setValue(LEGACY_KEY, Global, GH_TOKEN);
      cfg.setValue(LEGACY_KEY, Workspace, GH_TOKEN);
      env.ctx.fakeSecrets.failStore = true;
      await assertRejectsWith(env.store.migrateLegacySettings(), 'migration-failure', GH_TOKEN);
      assert.strictEqual(cfg.getValue(LEGACY_KEY, Global), GH_TOKEN);
      assert.strictEqual(cfg.getValue(LEGACY_KEY, Workspace), GH_TOKEN);
      assert.deepStrictEqual(cfg.updates, [], 'settings must not be modified');
      assert.deepStrictEqual(env.ctx.globalState.updates, []);
      assert.deepStrictEqual(env.ctx.workspaceState.updates, []);
    });

    it('T11: read failure during migration keeps the legacy setting', async () => {
      const env = setup();
      const cfg = env.settings.config(LEGACY_SECTION);
      cfg.setValue(LEGACY_KEY, Global, GH_TOKEN);
      env.ctx.fakeSecrets.failGet = true;
      await assertRejectsWith(env.store.migrateLegacySettings(), 'migration-failure', GH_TOKEN);
      assert.strictEqual(cfg.getValue(LEGACY_KEY, Global), GH_TOKEN);
    });

    it('T11: failure removing the legacy setting is reported without the value', async () => {
      const env = setup();
      const cfg = env.settings.config(LEGACY_SECTION);
      cfg.setValue(LEGACY_KEY, Global, GH_TOKEN);
      cfg.failUpdate = true;
      await assertRejectsWith(env.store.migrateLegacySettings(), 'migration-failure', GH_TOKEN);
      // secret stored before any removal attempt
      assert.strictEqual(env.ctx.fakeSecrets.data.get(GITHUB_SECRET_KEY), GH_TOKEN);
    });

    it('T11: initCredentialStore does not fail activation when migration fails', async () => {
      const ctx = createContext();
      ctx.fakeSecrets.failStore = true;
      const settings = createSettings();
      settings.config(LEGACY_SECTION).setValue(LEGACY_KEY, Global, GH_TOKEN);
      const store = await initCredentialStore(ctx, settings.provider);
      assert.ok(store instanceof CredentialStore);
      assert.strictEqual(settings.config(LEGACY_SECTION).getValue(LEGACY_KEY, Global), GH_TOKEN);
    });
  });
});
