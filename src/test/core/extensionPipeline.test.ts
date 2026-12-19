import 'mocha';
import * as assert from 'assert';
import type * as vscode from 'vscode';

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
    createStatusBarItem: () => ({ show: () => undefined, hide: () => undefined, dispose: () => undefined }),
    createTextEditorDecorationType: () => ({ key: 'test', dispose: () => undefined }),
    createWebviewPanel: () => ({
      webview: { html: '', onDidReceiveMessage: () => ({ dispose: () => undefined }) },
      reveal: () => undefined,
      onDidDispose: () => ({ dispose: () => undefined }),
      dispose: () => undefined
    }),
    registerWebviewViewProvider: () => ({ dispose: () => undefined }),
    registerTreeDataProvider: () => ({ dispose: () => undefined }),
    withProgress: async (_options: unknown, task: (p: unknown, t: unknown) => unknown) =>
      task({ report: () => undefined }, { isCancellationRequested: false })
  },
  workspace: {
    workspaceFolders: [],
    onDidChangeTextDocument: () => ({ dispose: () => undefined }),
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

const waitFor = async (condition: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 1500;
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

describe('extension: analyses go through the search pipeline (HU-07 / HU-01 T3)', () => {
  let extension: { activate: (context: vscode.ExtensionContext, vs?: unknown) => void; deactivate: () => void };

  before(() => {
    Module._load = function (request: string, parent: unknown, isMain: boolean) {
      return request === 'vscode' ? fakeVsCode : originalLoad.apply(this, [request, parent, isMain]);
    };
    const workspaceState = new Map<string, unknown>();
    const context = {
      subscriptions: [],
      extensionUri: { toString: () => 'file:///ext', fsPath: '/ext' },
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

  it('uses schemaAI.restrictedLicenses from the settings instead of a hard-coded list', async () => {
    state.config = { restrictedLicenses: ['MIT'] };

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
});
