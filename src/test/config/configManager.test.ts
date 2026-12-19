import 'mocha';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import {
  ALLOWED_LICENSES_SETTING,
  ConfigManager,
  DEFAULT_ALLOWED_LICENSES,
  DEFAULT_RESTRICTED_LICENSES,
  RESTRICTED_LICENSES_SETTING
} from '../../config/configManager';
import { DEFAULT_PROJECT_LICENSE, PROJECT_LICENSE_SETTING } from '../../config/settings';

interface UpdateCall {
  key: string;
  value: unknown;
  target: vscode.ConfigurationTarget | undefined;
}

interface FakeConfiguration {
  configuration: vscode.WorkspaceConfiguration;
  updates: UpdateCall[];
  /**
   * Builds a new configuration object over the same persisted values, the way
   * VS Code does when it reloads a window (the store survives, the object does not).
   */
  reload: () => vscode.WorkspaceConfiguration;
}

const fakeConfiguration = (initialValues: Record<string, unknown> = {}): FakeConfiguration => {
  const values: Record<string, unknown> = { ...initialValues };
  const updates: UpdateCall[] = [];

  const build = (): vscode.WorkspaceConfiguration =>
    ({
      get: <T>(key: string, defaultValue?: T): T | undefined =>
        Object.prototype.hasOwnProperty.call(values, key) ? (values[key] as T) : defaultValue,
      update: async (
        key: string,
        value: unknown,
        target?: vscode.ConfigurationTarget
      ): Promise<void> => {
        updates.push({ key, value, target });
        values[key] = value;
      }
    } as unknown as vscode.WorkspaceConfiguration);

  return { configuration: build(), updates, reload: build };
};

// vscode.ConfigurationTarget.Workspace; the real enum cannot be loaded by plain Mocha.
const WORKSPACE_TARGET = 2 as vscode.ConfigurationTarget;

describe('ConfigManager (HU-01 T3)', () => {
  it('reads the project license and the allowed / restricted lists from settings', () => {
    const { configuration } = fakeConfiguration({
      [PROJECT_LICENSE_SETTING]: 'Apache-2.0',
      [ALLOWED_LICENSES_SETTING]: ['MIT', 'Apache-2.0'],
      [RESTRICTED_LICENSES_SETTING]: ['GPL-3.0']
    });

    assert.deepStrictEqual(ConfigManager.getPolicy(configuration), {
      projectLicense: 'Apache-2.0',
      allowedLicenses: ['MIT', 'Apache-2.0'],
      restrictedLicenses: ['GPL-3.0']
    });
  });

  it('uses the prototype defaults when no value is configured', () => {
    const { configuration } = fakeConfiguration();

    assert.deepStrictEqual(ConfigManager.getPolicy(configuration), {
      projectLicense: DEFAULT_PROJECT_LICENSE,
      allowedLicenses: [...DEFAULT_ALLOWED_LICENSES],
      restrictedLicenses: [...DEFAULT_RESTRICTED_LICENSES]
    });
  });

  it('uses the default of each missing value independently', () => {
    const { configuration } = fakeConfiguration({
      [PROJECT_LICENSE_SETTING]: 'GPL-3.0',
      [ALLOWED_LICENSES_SETTING]: ['GPL-3.0']
    });

    assert.deepStrictEqual(ConfigManager.getPolicy(configuration), {
      projectLicense: 'GPL-3.0',
      allowedLicenses: ['GPL-3.0'],
      restrictedLicenses: [...DEFAULT_RESTRICTED_LICENSES]
    });
  });

  it('returns copies so callers cannot mutate the defaults', () => {
    const { configuration } = fakeConfiguration();
    const policy = ConfigManager.getPolicy(configuration);

    policy.allowedLicenses.push('GPL-3.0');
    policy.restrictedLicenses.length = 0;

    assert.deepStrictEqual(
      ConfigManager.getPolicy(configuration).allowedLicenses,
      [...DEFAULT_ALLOWED_LICENSES]
    );
    assert.deepStrictEqual(
      ConfigManager.getPolicy(configuration).restrictedLicenses,
      [...DEFAULT_RESTRICTED_LICENSES]
    );
  });

  it('saves the project license to workspace settings and reads it back', async () => {
    const { configuration, updates } = fakeConfiguration();

    await ConfigManager.saveProjectLicense(configuration, 'Apache-2.0', WORKSPACE_TARGET);

    assert.deepStrictEqual(updates, [
      { key: PROJECT_LICENSE_SETTING, value: 'Apache-2.0', target: WORKSPACE_TARGET }
    ]);
    assert.strictEqual(ConfigManager.getPolicy(configuration).projectLicense, 'Apache-2.0');
  });
});

describe('ConfigManager persistence (HU-01 T5)', () => {
  it('reads a saved project license back after a reload', async () => {
    const fake = fakeConfiguration();

    await ConfigManager.saveProjectLicense(fake.configuration, 'GPL-3.0', WORKSPACE_TARGET);

    const reloaded = fake.reload();
    assert.strictEqual(ConfigManager.getPolicy(reloaded).projectLicense, 'GPL-3.0');
  });

  it('persists the whole policy to workspace settings', async () => {
    const fake = fakeConfiguration();
    const policy = {
      projectLicense: 'Apache-2.0',
      allowedLicenses: ['MIT', 'Apache-2.0'],
      restrictedLicenses: ['GPL-3.0', 'AGPL-3.0']
    };

    await ConfigManager.savePolicy(fake.configuration, policy, WORKSPACE_TARGET);

    assert.deepStrictEqual(fake.updates, [
      { key: PROJECT_LICENSE_SETTING, value: 'Apache-2.0', target: WORKSPACE_TARGET },
      {
        key: ALLOWED_LICENSES_SETTING,
        value: ['MIT', 'Apache-2.0'],
        target: WORKSPACE_TARGET
      },
      {
        key: RESTRICTED_LICENSES_SETTING,
        value: ['GPL-3.0', 'AGPL-3.0'],
        target: WORKSPACE_TARGET
      }
    ]);
    assert.deepStrictEqual(ConfigManager.getPolicy(fake.reload()), policy);
  });

  it('keeps the persisted policy after several reloads', async () => {
    const fake = fakeConfiguration();
    const policy = {
      projectLicense: 'GPL-2.0',
      allowedLicenses: ['GPL-2.0'],
      restrictedLicenses: []
    };

    await ConfigManager.savePolicy(fake.configuration, policy, WORKSPACE_TARGET);

    assert.deepStrictEqual(ConfigManager.getPolicy(fake.reload()), policy);
    assert.deepStrictEqual(ConfigManager.getPolicy(fake.reload()), policy);
  });

  it('copies the license lists so later policy mutations do not leak into settings', async () => {
    const fake = fakeConfiguration();
    const policy = {
      projectLicense: 'ISC',
      allowedLicenses: ['ISC'],
      restrictedLicenses: ['SSPL']
    };

    await ConfigManager.savePolicy(fake.configuration, policy, WORKSPACE_TARGET);

    policy.allowedLicenses.push('AGPL-3.0');
    policy.restrictedLicenses.length = 0;

    assert.deepStrictEqual(ConfigManager.getPolicy(fake.reload()), {
      projectLicense: 'ISC',
      allowedLicenses: ['ISC'],
      restrictedLicenses: ['SSPL']
    });
  });
});

describe('ConfigManager: policy settings declared in package.json (HU-01 T3)', () => {
  interface ArraySetting {
    type?: string;
    items?: { type?: string };
    default?: unknown;
  }

  const contributedSetting = (key: string): ArraySetting | undefined => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')
    ) as { contributes?: { configuration?: { properties?: Record<string, ArraySetting> } } };
    return packageJson.contributes?.configuration?.properties?.[`schemaAI.${key}`];
  };

  it('declares schemaAI.allowedLicenses as a string array defaulting to DEFAULT_ALLOWED_LICENSES', () => {
    const setting = contributedSetting(ALLOWED_LICENSES_SETTING);
    assert.ok(setting, 'schemaAI.allowedLicenses must be contributed in package.json');
    assert.strictEqual(setting.type, 'array');
    assert.strictEqual(setting.items?.type, 'string');
    assert.deepStrictEqual(setting.default, [...DEFAULT_ALLOWED_LICENSES]);
  });

  it('declares schemaAI.restrictedLicenses as a string array defaulting to DEFAULT_RESTRICTED_LICENSES', () => {
    const setting = contributedSetting(RESTRICTED_LICENSES_SETTING);
    assert.ok(setting, 'schemaAI.restrictedLicenses must be contributed in package.json');
    assert.strictEqual(setting.type, 'array');
    assert.strictEqual(setting.items?.type, 'string');
    assert.deepStrictEqual(setting.default, [...DEFAULT_RESTRICTED_LICENSES]);
  });
});
