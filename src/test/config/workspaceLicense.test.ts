import 'mocha';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import type { ConfigurationWriter } from '../../config/configManager';
import { PROJECT_LICENSE_SETTING } from '../../config/settings';
import {
  APPLY_DETECTED_LICENSE_ACTION,
  DISMISS_DETECTED_LICENSE_ACTION,
  DISMISSED_LICENSE_PROPOSAL_KEY,
  LICENSE_FILE_CANDIDATES,
  WorkspaceLicenseDetector,
  detectLicenseFromText,
  detectWorkspaceLicense,
  offerWorkspaceLicense,
  proposeLicense,
  proposeWorkspaceLicense
} from '../../config/workspaceLicense';
import type {
  LicenseProposalDependencies,
  LicenseWorkspace
} from '../../config/workspaceLicense';

// vscode.ConfigurationTarget.Workspace; the real enum cannot be loaded by plain Mocha.
const WORKSPACE_TARGET = 2 as vscode.ConfigurationTarget;

const MIT_TEXT = `MIT License

Copyright (c) 2026 SchemAI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.`;

interface FakeWorkspace extends LicenseWorkspace {
  readonly reads: string[];
}

const fakeWorkspace = (files: Record<string, string>): FakeWorkspace => {
  const reads: string[] = [];
  return {
    workspaceFolders: [{ uri: '/workspace' }],
    joinPath: (root, name) => `${String(root)}/${name}`,
    fs: {
      readFile: async (uri) => {
        const path = String(uri);
        reads.push(path);
        const relative = path.replace(/^\/workspace\//, '');
        if (!Object.prototype.hasOwnProperty.call(files, relative)) {
          throw new Error(`ENOENT: ${path}`);
        }
        return Buffer.from(files[relative], 'utf8');
      }
    },
    reads
  };
};

interface UpdateCall {
  key: string;
  value: unknown;
  target: vscode.ConfigurationTarget | undefined;
}

interface FakeDependencies {
  dependencies: LicenseProposalDependencies;
  updates: UpdateCall[];
  messages: string[];
}

const fakeDependencies = (answer: string | undefined): FakeDependencies => {
  const updates: UpdateCall[] = [];
  const messages: string[] = [];
  const configuration = {
    get: <T>(_key: string, defaultValue?: T): T | undefined => defaultValue,
    update: async (
      key: string,
      value: unknown,
      target?: vscode.ConfigurationTarget
    ): Promise<void> => {
      updates.push({ key, value, target });
    }
  } as unknown as ConfigurationWriter;

  return {
    dependencies: {
      window: {
        showInformationMessage: async (message: string) => {
          messages.push(message);
          return answer;
        }
      },
      configuration,
      target: WORKSPACE_TARGET
    },
    updates,
    messages
  };
};

describe('workspace license detection (HU-01 T4)', () => {
  it('detects MIT from a LICENSE file with the MIT text', async () => {
    const license = await detectWorkspaceLicense(fakeWorkspace({ LICENSE: MIT_TEXT }));

    assert.strictEqual(license, 'MIT');
  });

  it('returns undefined when the workspace has no LICENSE file', async () => {
    const workspace = fakeWorkspace({ 'package.json': '{}' });

    assert.strictEqual(await detectWorkspaceLicense(workspace), undefined);
  });

  it('checks the documented candidate names in order', async () => {
    const workspace = fakeWorkspace({ 'LICENSE.md': MIT_TEXT });

    assert.strictEqual(await detectWorkspaceLicense(workspace), 'MIT');
    assert.deepStrictEqual(workspace.reads, ['/workspace/LICENSE', '/workspace/LICENSE.md']);
    assert.ok(LICENSE_FILE_CANDIDATES.indexOf('LICENSE') < LICENSE_FILE_CANDIDATES.indexOf('LICENSE.md'));
  });

  it('returns undefined when there is no open workspace folder', async () => {
    const workspace: LicenseWorkspace = {
      workspaceFolders: [],
      fs: { readFile: async () => Buffer.from(MIT_TEXT) }
    };

    assert.strictEqual(await detectWorkspaceLicense(workspace), undefined);
  });

  it('ignores an unrecognised license text instead of guessing', async () => {
    const workspace = fakeWorkspace({ LICENSE: 'All rights reserved. Proprietary software.' });

    assert.strictEqual(await detectWorkspaceLicense(workspace), undefined);
  });

  it('recognises other common licenses', () => {
    assert.strictEqual(
      detectLicenseFromText('Apache License\nVersion 2.0, January 2004'),
      'Apache-2.0'
    );
    assert.strictEqual(
      detectLicenseFromText('GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007'),
      'GPL-3.0'
    );
    assert.strictEqual(
      detectLicenseFromText('GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3'),
      'AGPL-3.0'
    );
    assert.strictEqual(detectLicenseFromText('SPDX-License-Identifier: BSD-3-Clause'), 'BSD-3-Clause');
    assert.strictEqual(detectLicenseFromText(''), undefined);
  });

  it('exposes the detector through the prototype-compatible class', async () => {
    const license = await WorkspaceLicenseDetector.detectWorkspaceLicense(
      fakeWorkspace({ LICENSE: MIT_TEXT })
    );

    assert.strictEqual(license, 'MIT');
  });
});

describe('workspace license proposal (HU-01 T4)', () => {
  it('does not save the license when the user dismisses the proposal', async () => {
    const workspace = fakeWorkspace({ LICENSE: MIT_TEXT });
    const { dependencies, updates, messages } = fakeDependencies(
      DISMISS_DETECTED_LICENSE_ACTION
    );

    const result = await proposeWorkspaceLicense(workspace, dependencies);

    assert.deepStrictEqual(result, { license: 'MIT', applied: false });
    assert.deepStrictEqual(updates, []);
    assert.strictEqual(messages.length, 1);
    assert.ok(messages[0].includes('MIT'));
  });

  it('does not save the license when the notification is closed', async () => {
    const { dependencies, updates } = fakeDependencies(undefined);

    const applied = await proposeLicense('MIT', dependencies);

    assert.strictEqual(applied, false);
    assert.deepStrictEqual(updates, []);
  });

  it('saves the accepted license to the workspace settings', async () => {
    const workspace = fakeWorkspace({ LICENSE: MIT_TEXT });
    const { dependencies, updates } = fakeDependencies(APPLY_DETECTED_LICENSE_ACTION);

    const result = await proposeWorkspaceLicense(workspace, dependencies);

    assert.deepStrictEqual(result, { license: 'MIT', applied: true });
    assert.deepStrictEqual(updates, [
      { key: PROJECT_LICENSE_SETTING, value: 'MIT', target: WORKSPACE_TARGET }
    ]);
  });

  it('does not propose anything when no license was detected', async () => {
    const workspace = fakeWorkspace({});
    const { dependencies, updates, messages } = fakeDependencies(
      APPLY_DETECTED_LICENSE_ACTION
    );

    const result = await proposeWorkspaceLicense(workspace, dependencies);

    assert.strictEqual(result, undefined);
    assert.deepStrictEqual(updates, []);
    assert.deepStrictEqual(messages, []);
  });

  it('detection alone never writes the configuration', async () => {
    const workspace = fakeWorkspace({ LICENSE: MIT_TEXT });
    const { dependencies, updates } = fakeDependencies(
      APPLY_DETECTED_LICENSE_ACTION
    );

    await detectWorkspaceLicense(workspace);

    assert.deepStrictEqual(updates, []);
    assert.ok(dependencies);
  });
});

describe('offering the workspace license on activation (HU-01 T4 wiring)', () => {
  const GPL_TEXT = 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\nCopyright (C) 2007 Free Software Foundation';

  it('proposes the detected license when it differs from the configured one, and saves it on accept', async () => {
    const { dependencies, updates, messages } = fakeDependencies(APPLY_DETECTED_LICENSE_ACTION);

    const result = await offerWorkspaceLicense(fakeWorkspace({ LICENSE: GPL_TEXT }), dependencies, 'MIT');

    assert.deepStrictEqual(result, { license: 'GPL-3.0', applied: true });
    assert.strictEqual(messages.length, 1);
    assert.deepStrictEqual(updates, [{ key: PROJECT_LICENSE_SETTING, value: 'GPL-3.0', target: WORKSPACE_TARGET }]);
  });

  it('does not ask again when the configured license already matches the LICENSE file', async () => {
    const { dependencies, updates, messages } = fakeDependencies(APPLY_DETECTED_LICENSE_ACTION);

    const result = await offerWorkspaceLicense(fakeWorkspace({ LICENSE: MIT_TEXT }), dependencies, ' mit ');

    assert.deepStrictEqual(result, { license: 'MIT', applied: false });
    assert.deepStrictEqual(messages, []);
    assert.deepStrictEqual(updates, []);
  });

  it('keeps the setting when the user dismisses the proposal', async () => {
    const { dependencies, updates } = fakeDependencies(DISMISS_DETECTED_LICENSE_ACTION);

    const result = await offerWorkspaceLicense(fakeWorkspace({ LICENSE: GPL_TEXT }), dependencies, 'MIT');

    assert.deepStrictEqual(result, { license: 'GPL-3.0', applied: false });
    assert.deepStrictEqual(updates, []);
  });

  it('does nothing without a recognisable LICENSE file', async () => {
    const { dependencies, messages } = fakeDependencies(APPLY_DETECTED_LICENSE_ACTION);
    assert.strictEqual(await offerWorkspaceLicense(fakeWorkspace({}), dependencies, 'MIT'), undefined);
    assert.deepStrictEqual(messages, []);
  });
});

describe('detectLicenseFromText with the full official SPDX texts (review #83 B1)', () => {
  // Fixtures live in src/ (not copied to out/ by tsc): resolve them from the compiled test.
  const FIXTURES = path.resolve(__dirname, '../../../src/test/fixtures/licenses');
  const fixture = (id: string): string => fs.readFileSync(path.join(FIXTURES, `${id}.txt`), 'utf8');

  const OFFICIAL = ['GPL-3.0', 'GPL-2.0', 'LGPL-3.0', 'LGPL-2.1', 'AGPL-3.0', 'MPL-2.0', 'MIT', 'Apache-2.0', 'BSD-3-Clause'];

  for (const id of OFFICIAL) {
    it(`detects the official ${id} text as ${id}`, () => {
      assert.strictEqual(detectLicenseFromText(fixture(id)), id);
    });
  }

  it('reads the title, not other licenses mentioned further down (GPL-3.0 mentions Affero and Lesser)', () => {
    const gpl3 = fixture('GPL-3.0');
    assert.ok(/GNU Affero General Public License/i.test(gpl3) && /GNU Lesser General Public License/i.test(gpl3));
    assert.strictEqual(detectLicenseFromText(gpl3), 'GPL-3.0');
  });

  it('respects the version in the title (GPL v2 is not GPL v3, LGPL 2.1 is not LGPL 3)', () => {
    assert.strictEqual(detectLicenseFromText('GNU GENERAL PUBLIC LICENSE\nVersion 2, June 1991'), 'GPL-2.0');
    assert.strictEqual(detectLicenseFromText('GNU LESSER GENERAL PUBLIC LICENSE\nVersion 2.1, February 1999'), 'LGPL-2.1');
    assert.strictEqual(detectLicenseFromText('GNU LESSER GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007'), 'LGPL-3.0');
  });

  it('does not guess from a license mentioned only after the first lines', () => {
    const preface = Array.from({ length: 20 }, (_, i) => `Project notes, line ${i + 1}.`).join('\n');
    assert.strictEqual(detectLicenseFromText(`${preface}\nSee the GNU Affero General Public License for details.`), undefined);
  });

  it("Yusuf's case: with projectLicense GPL-3.0 and the official GPL-3.0 file, nobody is asked to switch", async () => {
    const { dependencies, messages, updates } = fakeDependencies(APPLY_DETECTED_LICENSE_ACTION);

    const result = await offerWorkspaceLicense(fakeWorkspace({ LICENSE: fixture('GPL-3.0') }), dependencies, 'GPL-3.0');

    assert.deepStrictEqual(result, { license: 'GPL-3.0', applied: false });
    assert.deepStrictEqual(messages, []);
    assert.deepStrictEqual(updates, []);
  });
});

describe('offerWorkspaceLicense remembers "Not now" per workspace (review #83 B3)', () => {
  const GPL_TEXT = 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\nCopyright (C) 2007 Free Software Foundation';

  /** Stands in for context.workspaceState (a vscode.Memento). */
  const fakeMemory = () => {
    const values = new Map<string, unknown>();
    return {
      values,
      get: <T>(key: string): T | undefined => values.get(key) as T | undefined,
      update: async (key: string, value: unknown): Promise<void> => {
        values.set(key, value);
      }
    };
  };

  it('3 activations after "Not now" ask only once', async () => {
    const memory = fakeMemory();
    const { dependencies, messages, updates } = fakeDependencies(DISMISS_DETECTED_LICENSE_ACTION);

    for (let activation = 0; activation < 3; activation++) {
      await offerWorkspaceLicense(fakeWorkspace({ LICENSE: GPL_TEXT }), dependencies, 'MIT', memory);
    }

    assert.strictEqual(messages.length, 1);
    assert.deepStrictEqual(updates, []);
    assert.strictEqual(memory.values.get(DISMISSED_LICENSE_PROPOSAL_KEY), 'GPL-3.0');
  });

  it('asks again when the workspace LICENSE proposes another license', async () => {
    const memory = fakeMemory();
    const { dependencies, messages } = fakeDependencies(DISMISS_DETECTED_LICENSE_ACTION);

    await offerWorkspaceLicense(fakeWorkspace({ LICENSE: GPL_TEXT }), dependencies, 'MIT', memory);
    await offerWorkspaceLicense(fakeWorkspace({ LICENSE: MIT_TEXT }), dependencies, 'Apache-2.0', memory);

    assert.strictEqual(messages.length, 2);
    assert.strictEqual(memory.values.get(DISMISSED_LICENSE_PROPOSAL_KEY), 'MIT');
  });

  it('asks again next time when the notification was closed without an answer', async () => {
    const memory = fakeMemory();
    const { dependencies, messages } = fakeDependencies(undefined);

    await offerWorkspaceLicense(fakeWorkspace({ LICENSE: GPL_TEXT }), dependencies, 'MIT', memory);
    await offerWorkspaceLicense(fakeWorkspace({ LICENSE: GPL_TEXT }), dependencies, 'MIT', memory);

    assert.strictEqual(messages.length, 2);
    assert.strictEqual(memory.values.get(DISMISSED_LICENSE_PROPOSAL_KEY), undefined);
  });
});
