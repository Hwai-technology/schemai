import 'mocha';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import type { IAuditRecord } from '../../history/historyStorage';

// historyTreeProvider imports `vscode` at load time: serve a minimal fake.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const originalLoad = Module._load;

const fakeVsCode = {
  TreeItem: class {
    constructor(public label?: string, public collapsibleState?: number) {}
  },
  TreeItemCollapsibleState: { None: 0 },
  MarkdownString: class {
    constructor(public value = '') {}
  },
  ThemeIcon: class {
    constructor(public id: string, public color?: unknown) {}
  },
  ThemeColor: class {
    constructor(public id: string) {}
  },
  EventEmitter: class {
    event = () => ({ dispose: () => undefined });
    fire() {
      return undefined;
    }
  }
};

interface MenuEntry {
  command: string;
  when?: string;
  group?: string;
}

interface PackageJson {
  contributes?: {
    commands?: { command: string; title: string }[];
    menus?: Record<string, MenuEntry[]>;
  };
}

const readPackageJson = (): PackageJson =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')) as PackageJson;

const record = (reviewStatus: IAuditRecord['reviewStatus']): IAuditRecord => ({
  id: 'rec-1',
  timestamp: 0,
  filePath: 'file:///work/copied.ts',
  sourceUrl: 'gnu/checksum',
  license: 'GPL-3.0',
  riskLevel: 'high',
  reason: 'copied GPL code',
  reviewStatus
});

describe('History view: restoring ignored alerts (HU-13 T2)', () => {
  let PasteAuditTreeItem: new (entry: IAuditRecord) => { contextValue?: string };

  before(() => {
    Module._load = function (request: string, parent: unknown, isMain: boolean) {
      return request === 'vscode' ? fakeVsCode : originalLoad.apply(this, [request, parent, isMain]);
    };
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    PasteAuditTreeItem = require('../../views/historyTreeProvider').PasteAuditTreeItem;
  });

  after(() => {
    Module._load = originalLoad;
  });

  it('gives false-positive entries their own context value so they can offer "restore"', () => {
    assert.strictEqual(new PasteAuditTreeItem(record('FALSE_POSITIVE')).contextValue, 'falsePositiveAuditEntry');
  });

  it('keeps the existing context value for the other entries ("mark as false positive")', () => {
    assert.strictEqual(new PasteAuditTreeItem(record('PENDING')).contextValue, 'pasteAuditEntry');
    assert.strictEqual(new PasteAuditTreeItem(record('REVIEWED')).contextValue, 'pasteAuditEntry');
  });

  it('declares schemaAI.restoreAlert in package.json', () => {
    const commands = readPackageJson().contributes?.commands ?? [];
    assert.ok(commands.some((c) => c.command === 'schemaAI.restoreAlert'), 'schemaAI.restoreAlert must be contributed');
  });

  it('shows restore as an inline action on false-positive items only', () => {
    const items = readPackageJson().contributes?.menus?.['view/item/context'] ?? [];
    const restore = items.find((entry) => entry.command === 'schemaAI.restoreAlert');
    assert.ok(restore, 'restore must be in the history view item menu');
    assert.strictEqual(restore.group, 'inline');
    assert.ok(restore.when?.includes('view == schemaAI.auditHistoryView'), restore.when);
    assert.ok(restore.when?.includes('viewItem == falsePositiveAuditEntry'), restore.when);

    const markFalsePositive = items.find((entry) => entry.command === 'schemaAI.markFalsePositive');
    assert.ok(markFalsePositive?.when?.includes('viewItem == pasteAuditEntry'), 'mark as false positive stays on the other items');
  });
});
