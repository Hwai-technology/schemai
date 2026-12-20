import 'mocha';
import * as assert from 'assert';
import type * as vscode from 'vscode';
import { AnalysisQueue } from '../../analysis/analysisQueue';
import { HISTORY_STORAGE_KEY } from '../../history/historyStorage';

// Lazy require('vscode') calls inside the extension resolve to the fake below.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const originalLoad = Module._load;

/**
 * Phase 3: modules that existed but were not connected are wired in
 * activate(). Only paths without network access are exercised.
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
  get isEmpty(): boolean {
    return this.start.line === this.end.line && this.start.character === this.end.character;
  }
  contains(position: Position): boolean {
    return position.line >= this.start.line && position.line <= this.end.line;
  }
}

const uri = (path: string) => ({ toString: () => `file://${path}`, fsPath: path });

const GPL_LICENSE_FILE = 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\nCopyright (C) 2007 Free Software Foundation, Inc.';
const TWO_LINE_GPL_SELECTION = '// SPDX-License-Identifier: GPL-3.0-or-later\nint checksum(const char *buffer);';
const EDITED_DOCUMENT = uri('/work/src/copied.c');

const state = {
  config: {} as Record<string, unknown>,
  updates: [] as { key: string; value: unknown; target: unknown }[],
  shown: [] as Shown[],
  answers: [] as string[],
  quickPicks: [] as unknown[][],
  progress: [] as { title?: string; cancellable?: boolean }[],
  cancelled: false,
  /** Text of the selection; the 2-line GPL header when unset. */
  selectionText: undefined as string | undefined,
  /** Ranges passed to editor.setDecorations, in call order. */
  decorations: [] as unknown[][],
  /** Hover providers registered by activate(), in order. */
  hoverProviders: [] as Array<{ provideHover(document: unknown, position: unknown): unknown }>,
  diagnostics: new Map<string, unknown[]>(),
  configurationListeners: [] as Array<(event: { affectsConfiguration(section: string): boolean }) => void>
};

const commands = new Map<string, (...args: unknown[]) => unknown>();

const show = (kind: Shown['kind']) => async (message: string, ...items: unknown[]) => {
  const labels = items.filter((item): item is string => typeof item === 'string');
  state.shown.push({ kind, message, items: labels });
  return labels.find((label) => state.answers.includes(label));
};

const editor = {
  document: {
    uri: EDITED_DOCUMENT,
    languageId: 'c',
    getText: () => state.selectionText ?? TWO_LINE_GPL_SELECTION
  },
  selection: new Range(3, 0, 4, 30),
  setDecorations: (_type: unknown, ranges: unknown[]) => {
    state.decorations.push(ranges);
  }
};

const fakeVsCode: any = {
  commands: {
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      commands.set(id, handler);
      return { dispose: () => commands.delete(id) };
    },
    executeCommand: async () => undefined
  },
  languages: {
    createDiagnosticCollection: () => ({
      get: (u: { toString(): string }) => state.diagnostics.get(u.toString()),
      set: (u: { toString(): string }, diagnostics: unknown[]) => {
        state.diagnostics.set(u.toString(), [...diagnostics]);
      },
      delete: (u: { toString(): string }) => state.diagnostics.delete(u.toString()),
      clear: () => state.diagnostics.clear(),
      dispose: () => undefined
    }),
    registerHoverProvider: (_selector: unknown, provider: { provideHover(document: unknown, position: unknown): unknown }) => {
      state.hoverProviders.push(provider);
      return { dispose: () => undefined };
    },
    registerCodeActionsProvider: () => ({ dispose: () => undefined })
  },
  window: {
    activeTextEditor: editor,
    showInformationMessage: show('info'),
    showWarningMessage: show('warning'),
    showQuickPick: async (items: unknown[]) => {
      state.quickPicks.push(items);
      return items[0];
    },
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
    withProgress: async (
      options: { title?: string; cancellable?: boolean },
      task: (progress: unknown, token: unknown) => unknown
    ) => {
      state.progress.push(options);
      return task(
        { report: () => undefined },
        { get isCancellationRequested() { return state.cancelled; }, onCancellationRequested: () => ({ dispose: () => undefined }) }
      );
    }
  },
  workspace: {
    workspaceFolders: [{ uri: uri('/work'), name: 'work', index: 0 }],
    fs: {
      readFile: async (file: { fsPath: string }) => {
        if (file.fsPath === '/work/LICENSE') {
          return Buffer.from(GPL_LICENSE_FILE, 'utf8');
        }
        throw new Error(`ENOENT ${file.fsPath}`);
      }
    },
    onDidChangeTextDocument: () => ({ dispose: () => undefined }),
    onDidCloseTextDocument: () => ({ dispose: () => undefined }),
    onDidChangeConfiguration: (listener: (event: { affectsConfiguration(section: string): boolean }) => void) => {
      state.configurationListeners.push(listener);
      return { dispose: () => undefined };
    },
    getConfiguration: () => ({
      get: (key: string, defaultValue?: unknown) =>
        Object.prototype.hasOwnProperty.call(state.config, key) ? state.config[key] : defaultValue,
      update: async (key: string, value: unknown, target: unknown) => {
        state.updates.push({ key, value, target });
      }
    })
  },
  authentication: {
    getSession: async () => undefined,
    onDidChangeSessions: () => ({ dispose: () => undefined })
  },
  env: { clipboard: { readText: async () => '' } },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ProgressLocation: { Notification: 15 },
  Diagnostic: class {
    source?: string;
    constructor(public range: unknown, public message: string, public severity: number) {}
  },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  Range,
  Position,
  Uri: {
    file: (p: string) => uri(p),
    parse: (u: string) => ({ toString: () => u }),
    joinPath: (base: { fsPath: string }, ...segments: string[]) => uri(`${base.fsPath}/${segments.join('/')}`)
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

const waitFor = async (condition: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 1500;
  while (!condition()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}; shown: ${JSON.stringify(state.shown)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const run = async (command: string, ...args: unknown[]): Promise<unknown> => {
  const handler = commands.get(command);
  assert.ok(handler, `${command} must be registered`);
  return handler(...args);
};

const diagnosticsOfEditedDocument = () => state.diagnostics.get(EDITED_DOCUMENT.toString()) ?? [];

describe('extension: Phase 3 wiring', () => {
  let extension: { activate: (context: vscode.ExtensionContext, vs?: unknown) => void; deactivate: () => void };
  const workspaceState = new Map<string, unknown>();
  const proposalUpdates: { key: string; value: unknown; target: unknown }[] = [];
  const proposalMessages: Shown[] = [];

  before(async () => {
    Module._load = function (request: string, parent: unknown, isMain: boolean) {
      return request === 'vscode' ? fakeVsCode : originalLoad.apply(this, [request, parent, isMain]);
    };
    const context = {
      subscriptions: [],
      extensionUri: uri('/ext'),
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

    // The workspace LICENSE is GPL-3.0 while schemaAI.projectLicense is still the default (MIT).
    state.answers = ['Use this license'];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    extension = require('../../extension');
    extension.activate(context, fakeVsCode);
    await waitFor(() => state.updates.length > 0, 'the license proposal to be accepted').catch(() => undefined);
    proposalUpdates.push(...state.updates);
    proposalMessages.push(...state.shown);
  });

  beforeEach(() => {
    state.config = {};
    state.updates = [];
    state.shown = [];
    state.answers = [];
    state.quickPicks = [];
    state.progress = [];
    state.cancelled = false;
    state.selectionText = undefined;
    state.diagnostics.clear();
  });

  after(() => {
    extension.deactivate();
    Module._load = originalLoad;
  });

  describe('HU-01 T4: workspace license on activation', () => {
    it('proposes the LICENSE file of the workspace and saves it as the project license on accept', () => {
      const proposal = proposalMessages.find((m) => m.items.includes('Use this license'));
      assert.ok(proposal, `expected a license proposal, got ${JSON.stringify(proposalMessages)}`);
      assert.ok(proposal.message.includes('GPL-3.0'), proposal.message);
      assert.deepStrictEqual(proposalUpdates, [{ key: 'projectLicense', value: 'GPL-3.0', target: 2 }]);
    });
  });

  describe('HU-04 T3: settings apply without restarting', () => {
    it('clears the analysis cache when a schemaAI setting changes', () => {
      const queue = AnalysisQueue.getInstance();
      const originalClear = queue.clearCache.bind(queue);
      let cleared = 0;
      queue.clearCache = () => {
        cleared++;
        originalClear();
      };
      try {
        state.configurationListeners.forEach((listener) => listener({ affectsConfiguration: (s) => s === 'editor' }));
        assert.strictEqual(cleared, 0, 'changes to other extensions must not clear it');

        state.configurationListeners.forEach((listener) => listener({ affectsConfiguration: (s) => s === 'schemaAI' }));
        assert.strictEqual(cleared, 1);
      } finally {
        queue.clearCache = originalClear;
      }
    });
  });

  describe('HU-06 T2: manual analysis with a cancellable progress notification', () => {
    it('runs Analyze Selection inside a cancellable progress notification and reports the result', async () => {
      await run('schemaAI.analyzeSelection');
      await waitFor(() => diagnosticsOfEditedDocument().length === 1, 'the alert of the selection');

      assert.strictEqual(state.progress.length, 1);
      assert.strictEqual(state.progress[0].cancellable, true);
      assert.ok(/analy/i.test(state.progress[0].title ?? ''), state.progress[0].title);
    });

    it('analyses a selection shorter than schemaAI.minFragmentLines (manual analyses work on any size)', async () => {
      state.config = { minFragmentLines: 5 };

      await run('schemaAI.analyzeSelection');
      await waitFor(() => diagnosticsOfEditedDocument().length === 1, 'the alert of a 2-line selection');

      assert.ok(!state.shown.some((s) => /too short/i.test(s.message)));
    });

    it('shows only the NOT checked message, never "Analysis complete", when the code was not checked (review #83 B2)', async () => {
      // Signed out (getSession returns nothing) and no license header: GitHub would be needed.
      state.selectionText = 'export function computeRollingChecksum(payloadBuffer, windowSize) {\n  return payloadBuffer.length ^ windowSize;\n}';

      await run('schemaAI.analyzeSelection');
      await waitFor(() => state.shown.length > 0, 'the not-checked message');
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.ok(state.shown.some((s) => /NOT checked/.test(s.message)), JSON.stringify(state.shown));
      assert.ok(!state.shown.some((s) => /Analysis complete/.test(s.message)), JSON.stringify(state.shown));
    });

    it('shows "Analysis complete" after a selection that was checked', async () => {
      await run('schemaAI.analyzeSelection');
      await waitFor(() => state.shown.some((s) => /Analysis complete/.test(s.message)), 'the summary');
    });

    it('reports nothing when the user cancels before the analysis runs', async () => {
      state.cancelled = true;

      await run('schemaAI.analyzeSelection');
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.strictEqual(state.progress.length, 1);
      assert.deepStrictEqual(diagnosticsOfEditedDocument(), []);
      assert.ok(state.shown.some((s) => /cancelled/i.test(s.message)), JSON.stringify(state.shown));
    });
  });

  describe('HU-13 T2: restoring an ignored alert', () => {
    const ignoreTheAlertOfTheSelection = async (): Promise<string> => {
      state.answers = ['🛡️ Ignore Alert'];
      await run('schemaAI.analyzeSelection');
      await waitFor(() => state.shown.some((s) => s.items.includes('🛡️ Ignore Alert')), 'the risk warning');
      const ignored = () =>
        ((workspaceState.get(HISTORY_STORAGE_KEY) as { id: string; reviewStatus: string }[] | undefined) ?? [])
          .filter((r) => r.reviewStatus === 'FALSE_POSITIVE');
      await waitFor(() => ignored().length > 0 && diagnosticsOfEditedDocument().length === 0, 'the alert to be ignored');
      state.answers = [];
      return ignored()[ignored().length - 1].id;
    };

    it('schemaAI.restoreAlert on a history item shows the ignored alert again', async () => {
      const id = await ignoreTheAlertOfTheSelection();

      await run('schemaAI.restoreAlert', { entry: { id } });

      assert.strictEqual(diagnosticsOfEditedDocument().length, 1);
      const restored = (workspaceState.get(HISTORY_STORAGE_KEY) as { id: string; reviewStatus: string }[]).find((r) => r.id === id);
      assert.strictEqual(restored?.reviewStatus, 'PENDING');
    });

    it('schemaAI.restoreAlert from the Command Palette lets the user pick an ignored alert', async () => {
      const id = await ignoreTheAlertOfTheSelection();

      await run('schemaAI.restoreAlert');

      assert.strictEqual(state.quickPicks.length, 1);
      assert.ok(state.quickPicks[0].length >= 1);
      assert.strictEqual(diagnosticsOfEditedDocument().length, 1);
      const restored = (workspaceState.get(HISTORY_STORAGE_KEY) as { id: string; reviewStatus: string }[]).find((r) => r.id === id);
      assert.strictEqual(restored?.reviewStatus, 'PENDING');
    });

    it('tells the user when there is nothing to restore', async () => {
      // Restore everything that is still ignored, then ask again.
      for (const record of (workspaceState.get(HISTORY_STORAGE_KEY) as { id: string; reviewStatus: string }[]) ?? []) {
        if (record.reviewStatus === 'FALSE_POSITIVE') {
          await run('schemaAI.restoreAlert', { entry: { id: record.id } });
        }
      }
      state.shown = [];
      state.quickPicks = [];

      await run('schemaAI.restoreAlert');

      assert.deepStrictEqual(state.quickPicks, []);
      assert.ok(state.shown.some((s) => /no ignored alerts/i.test(s.message)), JSON.stringify(state.shown));
    });
  });

  describe('the Ignore quick fix (review #83 B6, already on main)', () => {
    type StoredRecord = { id: string; reviewStatus: string };
    const records = () => (workspaceState.get(HISTORY_STORAGE_KEY) as StoredRecord[] | undefined) ?? [];

    it('removes the alert from Problems, the underline and the hover at once, without a duplicate record', async () => {
      await run('schemaAI.analyzeSelection');
      await waitFor(() => diagnosticsOfEditedDocument().length === 1, 'the alert');
      const [diagnostic] = diagnosticsOfEditedDocument() as Array<{ range: Range }>;
      const inside = new Position(3, 1);
      const hover = state.hoverProviders[0];
      assert.ok(hover.provideHover({ uri: EDITED_DOCUMENT }, inside), 'the hover is shown before Ignore');
      const recordsBefore = records().length;
      state.decorations = [];

      await run('schemaAI.ignoreAlert', EDITED_DOCUMENT, diagnostic.range);

      assert.deepStrictEqual(diagnosticsOfEditedDocument(), [], 'gone from Problems');
      assert.strictEqual(hover.provideHover({ uri: EDITED_DOCUMENT }, inside), undefined, 'gone from the hover');
      assert.ok(state.decorations.length > 0, 'the underline is redrawn');
      assert.ok(state.decorations.every((ranges) => ranges.length === 0), JSON.stringify(state.decorations));
      assert.strictEqual(records().length, recordsBefore, 'the alert keeps its single history record');
      assert.strictEqual(records()[records().length - 1].reviewStatus, 'FALSE_POSITIVE');
    });
  });

  describe('HU-01 T4: "Not now" is remembered for the workspace (review #83 B3)', () => {
    it('asks once in 3 activations when the user answers "Not now"', async () => {
      state.answers = ['Not now'];
      const activateAgain = () =>
        extension.activate(
          {
            subscriptions: [],
            extensionUri: uri('/ext'),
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
          } as unknown as vscode.ExtensionContext,
          fakeVsCode
        );
      const questions = () => state.shown.filter((m) => m.items.includes('Use this license')).length;

      for (let activation = 0; activation < 3; activation++) {
        activateAgain();
        await new Promise((resolve) => setTimeout(resolve, 30));
      }

      assert.strictEqual(questions(), 1, JSON.stringify(state.shown));
      assert.deepStrictEqual(state.updates, [], 'the project license is not changed');
    });
  });
});
