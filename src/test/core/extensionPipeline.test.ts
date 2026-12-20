import 'mocha';
import * as assert from 'assert';
import { EventEmitter } from 'events';
import type * as vscode from 'vscode';
import { HISTORY_STORAGE_KEY } from '../../history/historyStorage';

// Lazy require('vscode') calls inside the extension resolve to the fake below.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const originalLoad = Module._load;

/**
 * HU-07 / HU-01 T3: activate() wires every analysis through the search
 * pipeline with the user's settings. Only paths that never reach the network
 * are exercised here (signed out, embedded license header, too short); the
 * GitHub paths are covered with fakes in analysisPipeline.test.ts.
 */
interface Shown {
  kind: 'warning' | 'info';
  message: string;
  items: string[];
}

class Position {
  constructor(public line: number, public character: number) {}
}

class Range {
  public start: Position;
  public end: Position;
  constructor(a: number | Position, b: number | Position, c?: number, d?: number) {
    if (typeof a === 'number') {
      this.start = new Position(a, b as number);
      this.end = new Position(c ?? a, d ?? (b as number));
    } else {
      this.start = a;
      this.end = b as Position;
    }
  }
  contains(position: Position): boolean {
    return position.line >= this.start.line && position.line <= this.end.line;
  }
  get isEmpty(): boolean {
    return this.start.line === this.end.line && this.start.character === this.end.character;
  }
}

const state = {
  clipboard: '',
  session: undefined as { accessToken: string; account: { label: string } } | undefined,
  config: {} as Record<string, unknown>,
  shown: [] as Shown[],
  executed: [] as string[],
  diagnostics: new Map<string, Array<{ message: string; severity: number }>>(),
  answer: undefined as string | undefined,
  /** Runs while the clipboard is read, i.e. after the command started (to simulate the user switching files). */
  onClipboardRead: undefined as (() => void) | undefined,
  /** When set, vscode.authentication.getSession rejects with it. */
  sessionError: undefined as Error | undefined
};

const commands = new Map<string, (...args: unknown[]) => unknown>();
interface WebviewViewProviderLike {
  resolveWebviewView(view: unknown, context: unknown, token: unknown): void;
}
/** Webview view providers the extension registered (the SchemAI Dashboard). */
const webviewViewProviders: WebviewViewProviderLike[] = [];

/** HTML of the Dashboard the last openDashboard() rendered. */
let lastDashboardHtml = '';

/** Opens the SchemAI Dashboard and returns a function that posts a message from its page. */
const openDashboard = (): ((message: unknown) => Promise<void>) => {
  let listener: ((message: unknown) => unknown) | undefined;
  const view = {
    webview: {
      options: {},
      html: '',
      asWebviewUri: (uri: unknown) => uri,
      cspSource: 'vscode-resource:',
      onDidReceiveMessage: (handler: (message: unknown) => unknown) => {
        listener = handler;
        return { dispose: () => undefined };
      }
    }
  };
  assert.strictEqual(webviewViewProviders.length, 1, 'the dashboard provider is registered');
  webviewViewProviders[0].resolveWebviewView(view, {}, { isCancellationRequested: false });
  lastDashboardHtml = view.webview.html;
  return async (message: unknown) => {
    await listener?.(message);
  };
};

/** Every status bar item the extension created. */
const statusBarItems: Array<{ text: string; shown: boolean }> = [];
/** Every webview panel the extension created (the risk card reuses its panel while it is open). */
const webviewPanels: Array<{ webview: { html: string } }> = [];
/** Listeners of vscode.workspace.onDidChangeTextDocument (the paste monitor), to simulate a real paste. */
const documentListeners: Array<(event: unknown) => void> = [];

const show = (kind: Shown['kind']) => async (message: string, ...items: string[]) => {
  state.shown.push({ kind, message, items });
  return items.includes(state.answer ?? '') ? state.answer : undefined;
};

const fakeVsCode: any = {
  commands: {
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      commands.set(id, handler);
      return { dispose: () => commands.delete(id) };
    },
    executeCommand: async (id: string) => {
      state.executed.push(id);
      return undefined;
    }
  },
  languages: {
    createDiagnosticCollection: () => ({
      get: (uri: { toString(): string }) => state.diagnostics.get(uri.toString()),
      set: (uri: { toString(): string }, diagnostics: Array<{ message: string; severity: number }>) => {
        state.diagnostics.set(uri.toString(), [...diagnostics]);
      },
      delete: (uri: { toString(): string }) => state.diagnostics.delete(uri.toString()),
      clear: () => state.diagnostics.clear(),
      dispose: () => undefined
    }),
    registerHoverProvider: () => ({ dispose: () => undefined }),
    registerCodeActionsProvider: () => ({ dispose: () => undefined })
  },
  window: {
    activeTextEditor: undefined,
    showInformationMessage: show('info'),
    showWarningMessage: show('warning'),
    showQuickPick: async () => undefined,
    createStatusBarItem: () => {
      const item = { text: '', shown: false, show: () => (item.shown = true), hide: () => undefined, dispose: () => undefined };
      statusBarItems.push(item);
      return item;
    },
    createTextEditorDecorationType: () => ({ key: 'test', dispose: () => undefined }),
    createWebviewPanel: () => {
      const panel = {
        webview: { html: '', onDidReceiveMessage: () => ({ dispose: () => undefined }) },
        reveal: () => undefined,
        onDidDispose: () => ({ dispose: () => undefined }),
        dispose: () => undefined
      };
      webviewPanels.push(panel);
      return panel;
    },
    registerWebviewViewProvider: (_viewType: string, provider: unknown) => {
      webviewViewProviders.push(provider as WebviewViewProviderLike);
      return { dispose: () => undefined };
    },
    registerTreeDataProvider: () => ({ dispose: () => undefined }),
    withProgress: async (_options: unknown, task: (p: unknown, t: unknown) => unknown) =>
      task({ report: () => undefined }, { isCancellationRequested: false })
  },
  workspace: {
    workspaceFolders: [],
    onDidChangeTextDocument: (listener: (event: unknown) => void) => {
      documentListeners.push(listener);
      return { dispose: () => undefined };
    },
    onDidCloseTextDocument: () => ({ dispose: () => undefined }),
    onDidChangeConfiguration: () => ({ dispose: () => undefined }),
    getConfiguration: () => ({
      get: (key: string, defaultValue?: unknown) =>
        Object.prototype.hasOwnProperty.call(state.config, key) ? state.config[key] : defaultValue,
      update: async () => undefined
    })
  },
  authentication: {
    getSession: async () => {
      if (state.sessionError) {
        throw state.sessionError;
      }
      return state.session;
    },
    onDidChangeSessions: () => ({ dispose: () => undefined })
  },
  env: {
    clipboard: {
      readText: async () => {
        state.onClipboardRead?.();
        return state.clipboard;
      }
    }
  },
  Diagnostic: class {
    source?: string;
    constructor(public range: unknown, public message: string, public severity: number) {}
  },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  Range,
  Position,
  Uri: {
    file: (p: string) => ({ toString: () => `file://${p}`, fsPath: p }),
    parse: (u: string) => ({ toString: () => u }),
    joinPath: (base: { toString(): string }, ...segments: string[]) => ({
      toString: () => `${base.toString()}/${segments.join('/')}`,
      fsPath: `${base.toString()}/${segments.join('/')}`
    })
  },
  CodeAction: class {
    constructor(public title: string, public kind: unknown) {}
  },
  CodeActionKind: { QuickFix: 'quickfix' },
  WorkspaceEdit: class {
    insert() {
      return undefined;
    }
  },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ProgressLocation: { Notification: 15 },
  TreeItem: class {
    constructor(public label?: string, public collapsibleState?: unknown) {}
  },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ThemeIcon: class {
    constructor(public id: string, public color?: unknown) {}
  },
  ThemeColor: class {
    constructor(public id: string) {}
  },
  MarkdownString: class {
    constructor(public value = '') {}
  },
  Hover: class {
    constructor(public contents: unknown, public range?: unknown) {}
  },
  EventEmitter: class {
    private listeners: Array<(data?: unknown) => void> = [];
    fire(data?: unknown) {
      this.listeners.forEach((listener) => listener(data));
    }
    event = (listener: (data?: unknown) => void) => {
      this.listeners.push(listener);
      return { dispose: () => undefined };
    };
  }
};

const UNKNOWN_DOCUMENT = 'file:///unknown';
/** Version in the fake context.extension.packageJSON: deliberately not the real one. */
const TEST_EXTENSION_VERSION = '9.8.7-test';

const PLAIN_CODE = [
  'export function computeRollingChecksum(payloadBuffer: Uint8Array, windowSize: number): number {',
  '  let accumulator = 0;',
  '  for (let index = 0; index < payloadBuffer.length; index++) {',
  '    accumulator = (accumulator * 31 + payloadBuffer[index]) % 65535;',
  '  }',
  '  return accumulator ^ windowSize;',
  '}'
].join('\n');

const GPL_CODE = [
  '// SPDX-License-Identifier: GPL-3.0-or-later',
  'int checksum(const char *buffer, int length) {',
  '  int total = 0;',
  '  for (int i = 0; i < length; i++) total += buffer[i];',
  '  return total;',
  '}'
].join('\n');

const MIT_CODE = GPL_CODE.replace('GPL-3.0-or-later', 'MIT');

const waitFor = async (condition: () => boolean, what: string, timeoutMs = 1500): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}; shown: ${JSON.stringify(state.shown)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const runCheckLastPasted = async (text: string): Promise<void> => {
  state.clipboard = text;
  const handler = commands.get('schemaAI.checkLastPasted');
  assert.ok(handler, 'schemaAI.checkLastPasted must be registered');
  await handler();
};

/** Runs an analysis, clicks "View Risk Card" on its warning and returns the card's HTML. */
const viewRiskCard = async (analyse: () => Promise<void>): Promise<string> => {
  webviewPanels.forEach((panel) => {
    panel.webview.html = '';
  });
  state.answer = '👁️ View Risk Card';
  try {
    await analyse();
    const rendered = () => webviewPanels.find((panel) => panel.webview.html.length > 0);
    await waitFor(() => rendered() !== undefined, 'the risk card');
    return rendered()?.webview.html ?? '';
  } finally {
    state.answer = undefined;
  }
};

describe('extension: analyses go through the search pipeline (HU-07 / HU-01 T3)', () => {
  let extension: { activate: (context: vscode.ExtensionContext, vs?: unknown) => void; deactivate: () => void };
  /** The extension's workspaceState (the audit history lives here). */
  const workspaceState = new Map<string, unknown>();

  before(() => {
    Module._load = function (request: string, parent: unknown, isMain: boolean) {
      return request === 'vscode' ? fakeVsCode : originalLoad.apply(this, [request, parent, isMain]);
    };
    const context = {
      subscriptions: [],
      extensionUri: { toString: () => 'file:///ext', fsPath: '/ext' },
      extension: { packageJSON: { version: TEST_EXTENSION_VERSION } },
      secrets: {
        get: async () => undefined,
        store: async () => undefined,
        delete: async () => undefined,
        onDidChange: () => ({ dispose: () => undefined })
      },
      workspaceState: {
        get: (key: string, fallback?: unknown) => workspaceState.get(key) ?? fallback,
        update: async (key: string, value: unknown) => {
          workspaceState.set(key, value);
        },
        keys: () => [...workspaceState.keys()]
      }
    } as unknown as vscode.ExtensionContext;

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    extension = require('../../extension');
    extension.activate(context, fakeVsCode);
  });

  beforeEach(() => {
    state.session = undefined;
    state.config = {};
    state.shown = [];
    state.executed = [];
    state.answer = undefined;
    state.onClipboardRead = undefined;
    state.sessionError = undefined;
    fakeVsCode.window.activeTextEditor = undefined;
    state.diagnostics.clear();
  });

  after(() => {
    extension.deactivate();
    Module._load = originalLoad;
  });

  it('shows "GitHub: not connected" in the status bar after activation without a session (acceptance bug 1)', () => {
    // Activated in before() with no GitHub session and no session change since.
    const githubItem = statusBarItems.find((item) => item.text.startsWith('GitHub:'));
    assert.ok(githubItem, JSON.stringify(statusBarItems));
    assert.strictEqual(githubItem.text, 'GitHub: not connected');
    assert.strictEqual(githubItem.shown, true);
  });

  it('warns a signed-out user that the code was NOT checked and offers "Sign in" (no false clean result)', async () => {
    state.answer = 'Sign in';

    await runCheckLastPasted(PLAIN_CODE);
    await waitFor(() => state.shown.length > 0, 'a message');
    await waitFor(() => state.executed.includes('schemaAI.login'), 'the Sign in button');

    assert.strictEqual(state.shown.length, 1);
    assert.strictEqual(state.shown[0].kind, 'warning');
    assert.ok(state.shown[0].message.includes('NOT checked'), state.shown[0].message);
    assert.deepStrictEqual(state.shown[0].items, ['Sign in']);
    assert.ok(!state.shown.some((s) => /compatible|no restricted/i.test(s.message)), 'must not claim the code is clean');
    assert.strictEqual(state.diagnostics.size, 0);
  });

  it('still reports an embedded GPL header without signing in, as a high alert in Problems', async () => {
    await runCheckLastPasted(GPL_CODE);
    await waitFor(() => state.shown.length > 0, 'the risk warning');

    const diagnostics = state.diagnostics.get(UNKNOWN_DOCUMENT) ?? [];
    assert.strictEqual(diagnostics.length, 1);
    assert.strictEqual(diagnostics[0].severity, 0, 'high -> Error');
    assert.ok(diagnostics[0].message.includes('GPL-3.0'), diagnostics[0].message);
    assert.ok(state.shown[0].message.includes('GPL-3.0'), state.shown[0].message);
    assert.ok(state.shown[0].message.includes('HIGH'), state.shown[0].message);
  });

  it('"View Risk Card" of a license found in a header has no Path row (acceptance bug 3)', async () => {
    const html = await viewRiskCard(() => runCheckLastPasted(GPL_CODE));

    assert.ok(html.includes('GPL-3.0'), html);
    assert.ok(!html.includes('<dt>Path</dt>'), html);
  });

  describe('Dashboard version badge (acceptance bug 7)', () => {
    const renderDashboard = (version?: string): string => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { SchemAISidebarViewProvider } = require('../../views/sidebarViewProvider');
      const historyManager = { onHistoryChanged: () => ({ dispose: () => undefined }), getRecords: () => [] };
      const provider = new SchemAISidebarViewProvider(historyManager, undefined, undefined, undefined, undefined, version);
      const view = { webview: { options: {}, html: '', asWebviewUri: (u: unknown) => u, onDidReceiveMessage: () => ({ dispose: () => undefined }) } };
      provider.resolveWebviewView(view, {}, {});
      return view.webview.html;
    };

    it('shows the version it was given, not a hard-coded one', () => {
      const html = renderDashboard('1.2.3');

      assert.ok(html.includes('<div class="version-pill">v1.2.3</div>'), html);
      assert.ok(!html.includes('v3.0.1'), 'no hard-coded version');
    });

    it('shows no version badge when the version is unknown', () => {
      const html = renderDashboard(undefined);

      assert.ok(!html.includes('class="version-pill"'), 'no badge rather than a wrong version');
    });

    it('activate() passes context.extension.packageJSON.version to the Dashboard', () => {
      openDashboard();

      assert.ok(lastDashboardHtml.includes(`<div class="version-pill">v${TEST_EXTENSION_VERSION}</div>`), lastDashboardHtml);
    });
  });

  describe('Dashboard "Details" opens the risk card of that record (acceptance bug 6)', () => {
    type StoredRecord = { id: string; license?: string; sourceUrl?: string };
    const records = () => (workspaceState.get(HISTORY_STORAGE_KEY) as StoredRecord[] | undefined) ?? [];
    const cardAfter = async (post: () => Promise<void>): Promise<string> => {
      webviewPanels.forEach((panel) => {
        panel.webview.html = '';
      });
      await post();
      const rendered = webviewPanels.find((panel) => panel.webview.html.length > 0);
      assert.ok(rendered, 'a risk card panel was rendered');
      return rendered.webview.html;
    };

    it('openEntry shows that record: license, source, reason and the pasted code, without an empty Path', async () => {
      const before = records().length;
      await runCheckLastPasted(GPL_CODE);
      await waitFor(() => records().length > before, 'the audit record');
      // The record is stored just before its code is kept; a user clicks long after both.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const record = records()[records().length - 1];
      state.shown = [];

      const post = openDashboard();
      const html = await cardAfter(() => post({ command: 'openEntry', id: record.id }));

      assert.ok(html.includes('GPL-3.0'), html);
      assert.ok(html.includes(record.sourceUrl ?? '<missing>'), html);
      assert.ok(html.includes('<dt>Reason</dt>'), html);
      assert.ok(html.includes('Pasted code') && html.includes('int checksum(const char *buffer, int length)'), html);
      assert.ok(!html.includes('<dt>Path</dt>'), 'a header license has no file path');
      assert.ok(!state.shown.some((m) => m.message.startsWith('SchemAI Audit [')), 'no notification instead of the card');
    });

    it('opens the card without the "Pasted code" section for a record whose code is not kept (older records)', async () => {
      const old = {
        id: 'older-record',
        timestamp: Date.now() - 86_400_000,
        filePath: 'file:///work/old.c',
        sourceUrl: 'gnu/old-source',
        license: 'GPL-3.0',
        riskLevel: 'high',
        reason: 'An older GPL alert',
        reviewStatus: 'PENDING'
      };
      workspaceState.set(HISTORY_STORAGE_KEY, [...records(), old]);

      const post = openDashboard();
      const html = await cardAfter(() => post({ command: 'openEntry', id: old.id }));

      assert.ok(html.includes('gnu/old-source') && html.includes('An older GPL alert'), html);
      assert.ok(!html.includes('Pasted code'), html);
      assert.ok(!html.includes('<dt>Path</dt>') && !html.includes('NaN'), html);
    });
  });

  it('Analyze File on GPL-3.0 code in a GPL-3.0 project says compatible, with no alert (acceptance bug 8)', async () => {
    // projectLicense GPL-3.0, restrictedLicenses left at its default (which includes GPL-3.0).
    state.config = { projectLicense: 'GPL-3.0' };
    fakeVsCode.window.activeTextEditor = {
      document: { uri: fakeVsCode.Uri.file('/work/gpl-project.c'), languageId: 'c', getText: () => GPL_CODE },
      selection: new Range(0, 0, 0, 0),
      setDecorations: () => undefined
    } as never;

    await commands.get('schemaAI.analyzeFile')?.();
    await waitFor(() => state.shown.length > 0, 'the result message');

    assert.deepStrictEqual(state.diagnostics.get('file:///work/gpl-project.c') ?? [], []);
    assert.ok(!state.shown.some((m) => m.kind === 'warning' || /restricted/.test(m.message)), JSON.stringify(state.shown));
    assert.ok(
      state.shown.some((m) => m.kind === 'info' && /GPL-3\.0.*is compatible with the project license \(GPL-3\.0\)/.test(m.message)),
      JSON.stringify(state.shown)
    );
  });

  describe('alerts follow their lines when code is added or removed above them (review #85, Malyus20)', () => {
    const fire = (document: string, text: string, range: Range) =>
      documentListeners.forEach((listener) =>
        listener({ document: { uri: fakeVsCode.Uri.file(document), languageId: 'c' }, contentChanges: [{ text, range }] })
      );
    const diagnosticsAt = (document: string) =>
      (state.diagnostics.get(`file://${document}`) ?? []) as unknown as Array<{ range: Range; message: string }>;

    it('pasting MIT-header code at line 6 keeps the GPL alert of the code pasted at line 10', async function () {
      this.timeout(5000);
      const document = '/work/paste-above.c';
      state.clipboard = GPL_CODE;
      fire(document, GPL_CODE, new Range(9, 0, 9, 0));
      await waitFor(() => diagnosticsAt(document).length === 1, 'the GPL alert', 3000);

      state.clipboard = MIT_CODE;
      fire(document, MIT_CODE, new Range(5, 0, 5, 0));
      await new Promise((resolve) => setTimeout(resolve, 900));

      const diagnostics = diagnosticsAt(document);
      assert.strictEqual(diagnostics.length, 1, 'the GPL code is still in the file');
      assert.ok(diagnostics[0].message.includes('GPL-3.0'), diagnostics[0].message);
      // MIT_CODE has no final newline: it adds one line break fewer than it has lines.
      assert.strictEqual(diagnostics[0].range.start.line, 9 + MIT_CODE.split('\n').length - 1, 'moved down with its code');
    });

    describe('edits at, inside or over an alert (review #85 round 2, Malyus20)', () => {
      // GPL_CODE has no final newline: pasted at line 10 it covers lines 10-15 (0-based 9-14), ending after '}'.
      const gplLines = GPL_CODE.split('\n');
      const gplEnd = { line: 9 + gplLines.length - 1, character: gplLines[gplLines.length - 1].length };
      const pasteGplAtLine10 = async (document: string): Promise<void> => {
        state.clipboard = GPL_CODE;
        fire(document, GPL_CODE, new Range(9, 0, 9, 0));
        await waitFor(() => diagnosticsAt(document).length === 1, 'the GPL alert', 3000);
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 900));

      it('paste GPL code, press Enter, paste clean code below: the GPL alert stays (blocker)', async function () {
        this.timeout(5000);
        const document = '/work/enter-then-paste.c';
        await pasteGplAtLine10(document);

        fire(document, '\n', new Range(gplEnd.line, gplEnd.character, gplEnd.line, gplEnd.character));
        state.clipboard = MIT_CODE;
        fire(document, MIT_CODE, new Range(gplEnd.line + 1, 0, gplEnd.line + 1, 0));
        await settle();

        const diagnostics = diagnosticsAt(document);
        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics));
        assert.ok(diagnostics[0].message.includes('GPL-3.0'), diagnostics[0].message);
        assert.deepStrictEqual(
          [diagnostics[0].range.start.line, diagnostics[0].range.end.line, diagnostics[0].range.end.character],
          [9, gplEnd.line, gplEnd.character],
          'the alert does not grow over the code typed or pasted after it'
        );
      });

      it('paste GPL code, undo, paste it again: exactly 1 alert, none with an empty range', async function () {
        this.timeout(5000);
        const document = '/work/undo-repaste.c';
        await pasteGplAtLine10(document);

        fire(document, '', new Range(9, 0, gplEnd.line, gplEnd.character)); // undo the paste
        state.clipboard = GPL_CODE;
        fire(document, GPL_CODE, new Range(9, 0, 9, 0));
        await settle();

        const diagnostics = diagnosticsAt(document);
        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics));
        const { start, end } = diagnostics[0].range;
        assert.ok(start.line !== end.line || start.character !== end.character, 'no empty-range alert');
      });

      it('paste GPL code, then paste clean code over the whole document: 0 alerts', async function () {
        this.timeout(5000);
        const document = '/work/replace-all.c';
        await pasteGplAtLine10(document);

        state.clipboard = MIT_CODE;
        fire(document, MIT_CODE, new Range(0, 0, gplEnd.line, gplEnd.character)); // select all, paste
        await settle();

        assert.deepStrictEqual(diagnosticsAt(document), []);
      });
    });

    it('deleting lines above an alert moves it up', async function () {
      this.timeout(5000);
      const document = '/work/delete-above.c';
      state.clipboard = GPL_CODE;
      fire(document, GPL_CODE, new Range(9, 0, 9, 0));
      await waitFor(() => diagnosticsAt(document).length === 1, 'the GPL alert', 3000);

      fire(document, '', new Range(2, 0, 5, 0));

      const [diagnostic] = diagnosticsAt(document);
      assert.strictEqual(diagnostic.range.start.line, 6);
      assert.strictEqual(diagnostic.range.end.line, 6 + GPL_CODE.split('\n').length - 1);
    });
  });

  it('uses schemaAI.restrictedLicenses from the settings instead of a hard-coded list', async () => {
    // MIT is in no default list; the project is not MIT (its own license is always compatible, bug 8).
    state.config = { projectLicense: 'Apache-2.0', restrictedLicenses: ['MIT'] };

    await runCheckLastPasted(MIT_CODE);
    await waitFor(() => state.shown.length > 0, 'the risk warning');

    const diagnostics = state.diagnostics.get(UNKNOWN_DOCUMENT) ?? [];
    assert.strictEqual(diagnostics.length, 1, 'MIT restricted by the user must be reported');
    assert.strictEqual(diagnostics[0].severity, 0);
  });

  it('clears the previous alert of the same range when the new analysis finds nothing risky', async () => {
    await runCheckLastPasted(GPL_CODE);
    await waitFor(() => (state.diagnostics.get(UNKNOWN_DOCUMENT) ?? []).length === 1, 'the GPL alert');
    await waitFor(() => state.shown.some((s) => s.message.includes('GPL-3.0')), 'the GPL warning');
    state.shown = [];

    await runCheckLastPasted(MIT_CODE);
    await waitFor(() => state.shown.length > 0, 'the result message');

    assert.strictEqual((state.diagnostics.get(UNKNOWN_DOCUMENT) ?? []).length, 0);
    assert.ok(/compatible/i.test(state.shown[0].message), state.shown[0].message);
  });

  it('explains a selection shorter than schemaAI.minFragmentLines instead of analysing it', async () => {
    state.config = { minFragmentLines: 10 };

    await runCheckLastPasted(PLAIN_CODE);
    await waitFor(() => state.shown.length > 0, 'the too-short message');

    assert.strictEqual(state.shown[0].kind, 'info');
    assert.ok(state.shown[0].message.includes('10'), state.shown[0].message);
    assert.strictEqual(state.diagnostics.size, 0);
  });

  it('says a manual check of code with nothing distinctive was NOT checked, never "no source found" (review #82 A2)', async () => {
    state.session = { accessToken: 'test-session', account: { label: 'tester' } };
    state.config = { minFragmentLines: 1 };

    await runCheckLastPasted('a = 1\nb = 2\nc = a + b');
    await waitFor(() => state.shown.length > 0, 'the result message');

    assert.ok(!state.shown.some((s) => /no public GitHub source/i.test(s.message)), JSON.stringify(state.shown));
    assert.ok(state.shown.some((s) => /could not check this fragment/i.test(s.message)), JSON.stringify(state.shown));
    assert.strictEqual(state.diagnostics.size, 0);
  });

  it('Check last pasted puts the alert in the document that was active when it was run (review #82 A6)', async () => {
    const editorFor = (path: string) => ({
      document: { uri: fakeVsCode.Uri.file(path), languageId: 'c', getText: () => '' },
      selection: new Range(10, 0, 15, 0),
      setDecorations: () => undefined
    });
    const original = editorFor('/work/original.c');
    const other = editorFor('/work/other.c');
    fakeVsCode.window.activeTextEditor = original;
    // The user switches to another file while SchemAI is still working on the command.
    state.onClipboardRead = () => {
      fakeVsCode.window.activeTextEditor = other;
    };

    await runCheckLastPasted(GPL_CODE);
    await waitFor(() => state.diagnostics.size > 0, 'the GPL alert');

    assert.strictEqual((state.diagnostics.get('file:///work/original.c') ?? []).length, 1, JSON.stringify([...state.diagnostics.keys()]));
    assert.strictEqual(state.diagnostics.get('file:///work/other.c'), undefined);
  });

  it('tells the user to sign in when the GitHub session cannot be read (review #82 A7)', async () => {
    state.sessionError = new Error('The GitHub authentication provider is not available');

    await runCheckLastPasted(PLAIN_CODE);
    await waitFor(() => state.shown.length > 0, 'a message');

    assert.strictEqual(state.shown[0].kind, 'warning');
    assert.ok(state.shown[0].message.includes('NOT checked'), state.shown[0].message);
    assert.deepStrictEqual(state.shown[0].items, ['Sign in']);
    assert.strictEqual(state.diagnostics.size, 0);
  });

  /**
   * Review #82 A10: signed in, with a fake GitHub behind the real HTTP
   * requester. https.get is replaced for this block only, so nothing can
   * reach the internet even if the wiring is broken. These tests fail if the
   * threshold is ignored, the requester is removed, releaseRange is removed
   * or a failed analysis is cached.
   */
  describe('signed in, with a fake GitHub behind the HTTP requester (review #82 A10)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const https = require('https');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const http = require('http');
    const realHttpsGet = https.get;
    const realHttpGet = http.get;

    interface FakeAnswer {
      status: number;
      body: string;
      headers?: Record<string, string>;
    }

    const github = {
      /** Repository -> [path, file content] returned by the code search and the contents API. */
      files: new Map<string, { path: string; content: string }>(),
      /** Repository -> SPDX id from /repos/{repo} and /repos/{repo}/license (absent: 404). */
      licenses: new Map<string, string>(),
      /** Repository -> stargazers_count and fork flag from /repos/{repo} (default: 0 stars, not a fork). */
      metadata: new Map<string, { stars?: number; fork?: boolean }>(),
      /** Repositories the next code search returns. */
      searchResults: [] as string[],
      offline: false,
      requests: [] as Array<{ url: string; authorization?: string }>
    };

    const answer = (url: URL): FakeAnswer => {
      if (url.hostname !== 'api.github.com') {
        return { status: 404, body: '{}' };
      }
      if (url.pathname === '/search/code') {
        const items = github.searchResults.map((repo) => {
          const file = github.files.get(repo);
          return {
            path: file?.path,
            url: `https://api.github.com/repositories/1/contents/${file?.path}?ref=abc123`,
            html_url: `https://github.com/${repo}/blob/abc123/${file?.path}`,
            repository: { full_name: repo }
          };
        });
        return { status: 200, body: JSON.stringify({ total_count: items.length, items }) };
      }
      const repository = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname);
      if (repository) {
        const name = decodeURIComponent(repository[1]);
        const spdx = github.licenses.get(name);
        if (!spdx) {
          return { status: 404, body: '{"message":"Not Found"}' };
        }
        const meta = github.metadata.get(name) ?? {};
        const body = {
          full_name: name,
          fork: meta.fork ?? false,
          stargazers_count: meta.stars ?? 0,
          license: { key: spdx.toLowerCase(), name: spdx, spdx_id: spdx }
        };
        return { status: 200, body: JSON.stringify(body) };
      }
      const license = /^\/repos\/([^/]+\/[^/]+)\/license$/.exec(url.pathname);
      if (license) {
        const spdx = github.licenses.get(decodeURIComponent(license[1]));
        return spdx
          ? { status: 200, body: JSON.stringify({ license: { key: spdx.toLowerCase(), name: spdx, spdx_id: spdx } }) }
          : { status: 404, body: '{"message":"Not Found"}' };
      }
      const contents = /^\/repos\/([^/]+\/[^/]+)\/contents\//.exec(url.pathname);
      if (contents) {
        const file = github.files.get(decodeURIComponent(contents[1]));
        return file ? { status: 200, body: file.content } : { status: 404, body: '' };
      }
      return { status: 404, body: '{}' };
    };

    /** Stands in for https.get: answers from `github`, asynchronously, like a real response. */
    const fakeGet = (target: URL | string, options: { headers?: Record<string, string> }, callback: (res: unknown) => void) => {
      const request = new EventEmitter() as EventEmitter & { setTimeout: () => unknown; destroy: (e?: Error) => void };
      request.setTimeout = () => request;
      request.destroy = (error?: Error) => {
        if (error) {
          request.emit('error', error);
        }
      };
      const url = new URL(String(target));
      github.requests.push({ url: url.toString(), authorization: options?.headers?.Authorization });
      setImmediate(() => {
        if (github.offline) {
          request.emit('error', new Error('getaddrinfo ENOTFOUND api.github.com'));
          return;
        }
        const reply = answer(url);
        const response = Object.assign(new EventEmitter(), {
          statusCode: reply.status,
          headers: reply.headers ?? {},
          resume: () => undefined
        });
        callback(response);
        setImmediate(() => {
          response.emit('data', Buffer.from(reply.body, 'utf8'));
          response.emit('end');
        });
      });
      return request;
    };

    /** Ten lines with distinctive identifiers, different for every name. */
    const codeNamed = (name: string): string =>
      [
        `export function ${name}RollingChecksum(payloadBuffer: Uint8Array, windowSize: number): number {`,
        '  let accumulator = 0;',
        '  for (let index = 0; index < payloadBuffer.length; index++) {',
        '    accumulator = (accumulator * 31 + payloadBuffer[index]) % 65535;',
        '  }',
        `  const normalisedChecksum = ${name}FinaliseValue(accumulator, windowSize);`,
        `  ${name}ReportTelemetry(normalisedChecksum, payloadBuffer.length);`,
        `  ${name}ValidateRange(normalisedChecksum, windowSize);`,
        `  ${name}PublishResult(normalisedChecksum ^ windowSize, payloadBuffer);`,
        '  return normalisedChecksum ^ windowSize;',
        '}'
      ].join('\n');

    /** A whole file around the copied code, as GitHub would serve it. */
    const fileAround = (code: string): string =>
      ['#include <stdint.h>', 'static int helperRoutine(int value) { return value * 2; }', code, 'static int trailingRoutine(void) { return 0; }'].join('\n');

    const publish = (repo: string, spdx: string, content: string): void => {
      github.files.set(repo, { path: 'src/checksum.c', content });
      github.licenses.set(repo, spdx);
      github.searchResults = [repo];
    };

    const editorAt = (path: string, fromLine: number) => ({
      document: { uri: fakeVsCode.Uri.file(path), languageId: 'c', getText: () => '' },
      selection: new Range(fromLine, 0, fromLine + 10, 0),
      setDecorations: () => undefined
    });

    /** What PasteMonitor sees when the user pastes `text` into `path` (an automatic analysis). */
    const paste = (path: string, text: string, fromLine: number): void => {
      state.clipboard = text;
      const event = {
        document: { uri: fakeVsCode.Uri.file(path), languageId: 'c' },
        contentChanges: [{ text, range: new Range(fromLine, 0, fromLine + 10, 0) }]
      };
      documentListeners.forEach((listener) => listener(event));
    };

    const diagnosticsOf = (path: string) => state.diagnostics.get(`file://${path}`) ?? [];

    before(() => {
      https.get = fakeGet;
      http.get = () => {
        throw new Error('no plain-http request is expected in this test');
      };
    });

    after(() => {
      https.get = realHttpsGet;
      http.get = realHttpGet;
    });

    beforeEach(() => {
      state.session = { accessToken: 'test-session', account: { label: 'tester' } };
      github.files.clear();
      github.licenses.clear();
      github.metadata.clear();
      github.searchResults = [];
      github.offline = false;
      github.requests = [];
    });

    it('searches GitHub through the HTTP requester and reports a GPL source as a high alert', async () => {
      const code = codeNamed('wired');
      publish('gnu/wired-checksum', 'GPL-3.0', fileAround(code));

      await runCheckLastPasted(code);
      await waitFor(() => (state.diagnostics.get(UNKNOWN_DOCUMENT) ?? []).length === 1, 'the GPL alert');

      assert.ok(github.requests.some((r) => r.url.startsWith('https://api.github.com/search/code?q=')), JSON.stringify(github.requests));
      assert.ok(github.requests.every((r) => r.authorization === 'Bearer test-session'));
      const [diagnostic] = state.diagnostics.get(UNKNOWN_DOCUMENT) ?? [];
      assert.strictEqual(diagnostic.severity, 0, 'high -> Error');
      assert.ok(diagnostic.message.includes('GPL-3.0') && diagnostic.message.includes('gnu/wired-checksum'), diagnostic.message);
    });

    it('"Explain with AI" on a warning explains that alert, not the last one recorded (P11)', async () => {
      // One analysis gives one (canonical) source, so the GPL warning is answered only after
      // a second analysis has recorded an MIT alert: the warning must still explain GPL.
      const gplCode = codeNamed('severalSourcesGpl');
      const mitCode = codeNamed('severalSourcesMit');
      // Without a key the provider is never called: the fixed summary names the explained license.
      state.config = { llmProvider: 'deepseek', llmLocale: 'en' };
      const explanation = () => state.shown.find((m) => m.message.includes('AI Explanation'))?.message;
      const originalExecute = fakeVsCode.commands.executeCommand;
      const originalWarning = fakeVsCode.window.showWarningMessage;
      let answerWarning: ((item: string) => void) | undefined;
      fakeVsCode.commands.executeCommand = async (id: string, ...args: unknown[]) => commands.get(id)?.(...args);
      fakeVsCode.window.showWarningMessage = (message: string, ...items: string[]) => {
        state.shown.push({ kind: 'warning', message, items });
        return new Promise<string>((resolve) => {
          answerWarning = resolve;
        });
      };
      try {
        publish('gnu/several-sources', 'GPL-3.0', fileAround(gplCode));
        await runCheckLastPasted(gplCode);
        await waitFor(() => answerWarning !== undefined, 'the GPL warning');

        publish('mit/several-sources', 'MIT', fileAround(mitCode));
        await runCheckLastPasted(mitCode);
        await waitFor(() => state.shown.some((m) => m.message.includes('mit/several-sources')), 'the MIT result');

        answerWarning?.('🤖 Explain with AI');
        await waitFor(() => explanation() !== undefined, 'the explanation');
        assert.ok(explanation()?.includes('GPL-3.0 is a strong copyleft'), explanation());

        // From a menu, VS Code passes a Uri instead of a record id: the latest alert is explained.
        state.shown = [];
        await commands.get('schemaAI.explainRiskWithAI')?.(fakeVsCode.Uri.file('/work/a.c'));
        await waitFor(() => explanation() !== undefined, 'the explanation from the menu');
        assert.ok(explanation()?.includes('MIT is a permissive license'), explanation());
      } finally {
        fakeVsCode.commands.executeCommand = originalExecute;
        fakeVsCode.window.showWarningMessage = originalWarning;
      }
    });

    it('reports the canonical source (expressjs/express, MIT) and not a repository that vendored it (acceptance bug 5)', async () => {
      const code = codeNamed('sendFile');
      const file = { path: 'lib/response.js', content: fileAround(code) };
      github.files.set('Eric-Gurt/StarDefenders2D', { ...file, path: 'node_modules/express/lib/response.js' });
      github.files.set('expressjs/express', file);
      github.licenses.set('Eric-Gurt/StarDefenders2D', 'GPL-3.0');
      github.licenses.set('expressjs/express', 'MIT');
      github.metadata.set('Eric-Gurt/StarDefenders2D', { stars: 3 });
      github.metadata.set('expressjs/express', { stars: 65000 });
      github.searchResults = ['Eric-Gurt/StarDefenders2D', 'expressjs/express'];

      await runCheckLastPasted(code);
      await waitFor(() => state.shown.length > 0, 'the result message');

      assert.deepStrictEqual(state.diagnostics.get(UNKNOWN_DOCUMENT) ?? [], [], 'MIT in an MIT project: no alert');
      assert.ok(!state.shown.some((m) => m.kind === 'warning'), JSON.stringify(state.shown));
      assert.ok(
        state.shown.some((m) => m.kind === 'info' && m.message.includes('Code analyzed — MIT (expressjs/express) is compatible')),
        JSON.stringify(state.shown)
      );
    });

    it('"View Risk Card" shows the path of the matched file in the source repository (acceptance bug 3)', async () => {
      const code = codeNamed('riskCardPath');
      publish('gnu/risk-card-path', 'GPL-3.0', fileAround(code));

      const html = await viewRiskCard(() => runCheckLastPasted(code));

      assert.ok(html.includes('<dt>Path</dt><dd>src/checksum.c</dd>'), html);
    });

    it('Dashboard "Details" of a GitHub record shows its file path, link and similarity (acceptance bug 6)', async () => {
      const code = codeNamed('dashboardDetails');
      publish('gnu/dashboard-details', 'GPL-3.0', fileAround(code));
      type StoredRecord = { id: string; sourceUrl?: string };
      const records = () => (workspaceState.get(HISTORY_STORAGE_KEY) as StoredRecord[] | undefined) ?? [];

      await runCheckLastPasted(code);
      await waitFor(() => records().some((r) => r.sourceUrl === 'gnu/dashboard-details'), 'the audit record');
      await new Promise((resolve) => setTimeout(resolve, 20));
      const record = records().find((r) => r.sourceUrl === 'gnu/dashboard-details');
      webviewPanels.forEach((panel) => {
        panel.webview.html = '';
      });

      await openDashboard()({ command: 'openEntry', id: record?.id });

      const html = webviewPanels.find((panel) => panel.webview.html.length > 0)?.webview.html ?? '';
      assert.ok(html.includes('<dt>Path</dt><dd>src/checksum.c</dd>'), html);
      assert.ok(html.includes('href="https://github.com/gnu/dashboard-details/blob/abc123/src/checksum.c"'), html);
      assert.ok(html.includes('<dt>Similarity</dt><dd>100 %</dd>'), html);
      assert.ok(html.includes('dashboardDetailsRollingChecksum'), 'the pasted code');
    });

    it('applies schemaAI.similarityThreshold: a half-copied file is reported only under a low threshold', async () => {
      const code = codeNamed('halfway');
      const firstHalf = code.split('\n').slice(0, 5).join('\n');
      publish('gnu/halfway-checksum', 'GPL-3.0', fileAround(firstHalf));

      state.config = { similarityThreshold: 0.8 };
      await runCheckLastPasted(code);
      await waitFor(() => state.shown.length > 0, 'the result message');
      assert.ok(/no public GitHub source found with at least 80%/.test(state.shown[0].message), state.shown[0].message);
      assert.strictEqual(state.diagnostics.size, 0, 'below the threshold: no alert');

      state.shown = [];
      state.config = { similarityThreshold: 0.3 };
      await runCheckLastPasted(code);
      await waitFor(() => (state.diagnostics.get(UNKNOWN_DOCUMENT) ?? []).length === 1, 'the alert above the lower threshold');
    });

    it('an alert replaced by a new analysis of its range never comes back (releaseRange)', async function () {
      this.timeout(5000);
      const document = '/work/replaced.c';
      fakeVsCode.window.activeTextEditor = editorAt(document, 10);

      // 1. GPL code in lines 10-20: high alert.
      const gplCode = codeNamed('replacedGpl');
      publish('gnu/replaced-gpl', 'GPL-3.0', fileAround(gplCode));
      await runCheckLastPasted(gplCode);
      await waitFor(() => diagnosticsOf(document).length === 1, 'the first GPL alert');

      // 2. The same lines now hold MIT code: the GPL alert goes away.
      const mitCode = codeNamed('replacedMit');
      publish('mit/replaced-mit', 'MIT', fileAround(mitCode));
      await runCheckLastPasted(mitCode);
      await waitFor(() => diagnosticsOf(document).length === 0, 'the GPL alert to be replaced');

      // 3. Another GPL alert lower in the file, which the user ignores: the document is redrawn.
      fakeVsCode.window.activeTextEditor = editorAt(document, 40);
      state.answer = '🛡️ Ignore Alert';
      const otherGpl = codeNamed('replacedOther');
      publish('gnu/replaced-other', 'GPL-3.0', fileAround(otherGpl));
      await runCheckLastPasted(otherGpl);
      // The warning is shown after the alert is reported; the fake clicks Ignore at once.
      await waitFor(() => state.shown.some((m) => m.message.includes('gnu/replaced-other')), 'the second GPL warning');
      await waitFor(() => diagnosticsOf(document).length === 0, 'the redraw after Ignore, without the replaced alert');
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepStrictEqual(diagnosticsOf(document), [], 'the alert of step 1 must not be redrawn');
    });

    it('Analyze File after a paste adds no second alert for the same code and source (review #83 B8)', async function () {
      this.timeout(6000);
      const document = '/work/paste-then-file.c';
      const code = codeNamed('pasteThenFile');
      // The copied file, with the code from line 8 on; the local file is the same.
      const fileText = [
        '#include <stdint.h>',
        '#include <stddef.h>',
        '',
        'static int helperRoutine(int value) { return value * 2; }',
        'static int otherRoutine(int value) { return value + 7; }',
        'static int thirdRoutine(int value) { return value - 3; }',
        '',
        '',
        code,
        'static int trailingRoutine(void) { return 0; }'
      ].join('\n');
      publish('gnu/paste-then-file', 'GPL-3.0', fileText);
      type StoredRecord = { filePath: string; sourceUrl: string };
      const recordsOf = () =>
        ((workspaceState.get(HISTORY_STORAGE_KEY) as StoredRecord[] | undefined) ?? []).filter(
          (record) => record.filePath === `file://${document}` && record.sourceUrl === 'gnu/paste-then-file'
        );

      // 1. The paste: one alert at the pasted lines (8-18).
      paste(document, code, 8);
      await waitFor(() => diagnosticsOf(document).length === 1, 'the paste alert', 3000);
      assert.strictEqual(recordsOf().length, 1);

      // 2. Analyze File on the same document, no selection.
      fakeVsCode.window.activeTextEditor = {
        document: { uri: fakeVsCode.Uri.file(document), languageId: 'c', getText: () => fileText },
        selection: new Range(30, 0, 30, 0),
        setDecorations: () => undefined
      } as never;
      state.shown = [];
      await commands.get('schemaAI.analyzeFile')?.();

      assert.strictEqual(diagnosticsOf(document).length, 1, JSON.stringify(diagnosticsOf(document)));
      assert.strictEqual(recordsOf().length, 1, 'no duplicate history record');
      assert.ok(
        state.shown.some((m) => m.message.includes('gnu/paste-then-file')),
        `the user is told what was found: ${JSON.stringify(state.shown)}`
      );
      assert.ok(!state.shown.some((m) => /no public GitHub source found/.test(m.message)));
    });

    it('the diagnostic covers the whole pasted range: lines 10-48, not the first character (acceptance bug 2)', async function () {
      this.timeout(6000);
      const document = '/work/whole-range.c';
      const pasted = Array.from(
        { length: 39 },
        (_, i) => `  int wholeRangeStage${i} = computeWholeRangeStage${i}(inputBuffer${i}, outputBuffer${i});`
      );
      publish('gnu/whole-range', 'GPL-3.0', fileAround(pasted.join('\n')));
      const text = `${pasted.join('\n')}\n`;
      state.clipboard = text;

      // VS Code reports a paste into an empty line as an insertion at an empty range.
      const event = { document: { uri: fakeVsCode.Uri.file(document), languageId: 'c' }, contentChanges: [{ text, range: new Range(9, 0, 9, 0) }] };
      documentListeners.forEach((listener) => listener(event));
      await waitFor(() => diagnosticsOf(document).length === 1, 'the paste alert', 3000);

      const [diagnostic] = diagnosticsOf(document) as unknown as Array<{ range: Range }>;
      assert.deepStrictEqual(
        { start: diagnostic.range.start, end: diagnostic.range.end },
        { start: new Position(9, 0), end: new Position(47, pasted[38].length) }
      );
    });

    it('one paste gives one diagnostic, one record and one warning (acceptance bug 4)', async function () {
      this.timeout(6000);
      const document = '/work/test2.c';
      const code = codeNamed('onePaste');
      // The same GPL file vendored in three repositories: still one source.
      for (const repo of ['gnu/one-paste', 'vendor-a/one-paste', 'vendor-b/one-paste']) {
        github.files.set(repo, { path: 'src/checksum.c', content: fileAround(code) });
        github.licenses.set(repo, 'GPL-3.0');
      }
      github.searchResults = ['gnu/one-paste', 'vendor-a/one-paste', 'vendor-b/one-paste'];
      state.clipboard = code;
      const lines = code.split('\n');
      const lastLine = lines.length - 1;
      type StoredRecord = { filePath: string };
      const recordsOf = () =>
        ((workspaceState.get(HISTORY_STORAGE_KEY) as StoredRecord[] | undefined) ?? []).filter(
          (record) => record.filePath === `file://${document}`
        );
      const fire = (text: string, range: Range) =>
        documentListeners.forEach((listener) =>
          listener({ document: { uri: fakeVsCode.Uri.file(document), languageId: 'c' }, contentChanges: [{ text, range }] })
        );

      // One paste: the insertion, the same event again, then the editor re-indenting the pasted lines.
      fire(code, new Range(0, 0, 0, 0));
      fire(code, new Range(0, 0, 0, 0));
      fire(lines.map((line) => `  ${line}`).join('\n'), new Range(0, 0, lastLine, lines[lastLine].length));
      await waitFor(() => diagnosticsOf(document).length > 0, 'the paste alert', 3000);
      await new Promise((resolve) => setTimeout(resolve, 900));

      assert.strictEqual(diagnosticsOf(document).length, 1, JSON.stringify(diagnosticsOf(document)));
      assert.strictEqual(recordsOf().length, 1, 'one history record');
      assert.strictEqual(state.shown.filter((m) => m.kind === 'warning').length, 1, JSON.stringify(state.shown));
    });

    it('alerts in every file the same code is pasted into, without searching again (review #83 B7)', async function () {
      this.timeout(6000);
      const code = codeNamed('twoFiles');
      publish('gnu/two-files-checksum', 'GPL-3.0', fileAround(code));

      paste('/work/first.c', code, 0);
      await waitFor(() => diagnosticsOf('/work/first.c').length === 1, 'the alert in the first file', 3000);
      const searches = () => github.requests.filter((r) => r.url.includes('/search/code')).length;
      const searchesAfterFirst = searches();

      paste('/work/second.c', code, 30);
      await waitFor(() => diagnosticsOf('/work/second.c').length === 1, 'the alert in the second file', 3000);

      assert.strictEqual(diagnosticsOf('/work/first.c').length, 1, 'the first file keeps its alert');
      assert.strictEqual(searches(), searchesAfterFirst, 'the cached result is reused, GitHub is not searched again');
    });

    it('analyses a paste again after GitHub could not be reached (failed analyses are not cached)', async function () {
      this.timeout(6000);
      const document = '/work/retried.c';
      const code = codeNamed('retried');
      publish('gnu/retried-checksum', 'GPL-3.0', fileAround(code));

      github.offline = true;
      paste(document, code, 0);
      await waitFor(() => state.shown.some((s) => /Could not reach GitHub/.test(s.message)), 'the offline warning', 3000);
      assert.deepStrictEqual(diagnosticsOf(document), []);

      github.offline = false;
      paste(document, code, 0);
      await waitFor(() => diagnosticsOf(document).length === 1, 'the GPL alert of the second paste', 3000);
    });
  });
});
