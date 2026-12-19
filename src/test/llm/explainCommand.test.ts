import 'mocha';
import * as assert from 'assert';
import * as http from 'http';
import type { AddressInfo } from 'net';

/* The whole extension runs here with a fake `vscode` module and a real local HTTP server as the AI service. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');

const GPL_CODE =
  '/* GNU General Public License Free Software Foundation, either version 3 of the License.\n' +
  ' * without even the implied warranty of merchantability */\n' +
  'int compute_checksum(const char *buffer) { return buffer[0]; }';

const wait = async (condition: () => boolean): Promise<void> => {
  // At least one timer tick, so pending promises of the extension finish first.
  for (let i = 0; i === 0 || (i < 200 && !condition()); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(condition(), 'timed out waiting');
};

describe('Explain with AI command (P11)', () => {
  const originalLoad = Module._load;
  let server: http.Server;
  let requests: { messages: { content: string }[] }[];

  beforeEach(async () => {
    requests = [];
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        requests.push(JSON.parse(body));
        const content = JSON.stringify({
          compatibility: 'incompatible', summary: 'Generated text.', obligations: [], actions: []
        });
        res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    Module._load = originalLoad;
    await new Promise((resolve) => server.close(resolve));
  });

  it('sends the analysed code and the real project license, not the file path', async () => {
    const commands = new Map<string, (...args: unknown[]) => unknown>();
    const shown: string[] = [];
    const settings: Record<string, unknown> = {
      projectLicense: 'Apache-2.0', llmProvider: 'local', llmModel: 'm', llmLocale: 'en',
      llmEndpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`
    };
    const none = { dispose: () => undefined };
    const uri = { toString: () => 'file:///c%3A/Users/jane/secret-project/a.c', fsPath: 'C:\\Users\\jane\\secret-project\\a.c' };
    const selection = { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 3, character: 0 } };
    const editor = { document: { uri, languageId: 'c', getText: () => GPL_CODE }, selection, setDecorations: () => undefined };
    const state = new Map<string, unknown>();
    const secrets = new Map<string, string>();
    const item = () => ({ show: () => undefined, hide: () => undefined, ...none });
    const explicit: Record<string, unknown> = {
      window: new Proxy({
        activeTextEditor: editor,
        createStatusBarItem: item,
        createTextEditorDecorationType: () => none,
        showInformationMessage: async (m: string) => { shown.push(m); },
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
        withProgress: async (_o: unknown, task: (p: unknown, t: unknown) => unknown) =>
          task({ report: () => undefined }, { isCancellationRequested: false, onCancellationRequested: () => none })
      } as Record<string, unknown>, { get: (t, k: string) => t[k] ?? (() => none) }),
      commands: {
        registerCommand: (id: string, run: (...args: unknown[]) => unknown) => { commands.set(id, run); return none; },
        executeCommand: async () => undefined
      },
      workspace: new Proxy({
        workspaceFolders: undefined,
        getConfiguration: () => ({
          get: (key: string, fallback?: unknown) => settings[key] ?? fallback,
          update: async () => undefined,
          inspect: () => undefined
        })
      } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : () => none) }),
      languages: {
        createDiagnosticCollection: () => ({ get: () => [], set: () => undefined, delete: () => undefined, clear: () => undefined, ...none }),
        registerHoverProvider: () => none,
        registerCodeActionsProvider: () => none
      },
      authentication: { getSession: async () => undefined, onDidChangeSessions: () => none },
      env: { language: 'en', clipboard: { readText: async () => '' } },
      StatusBarAlignment: { Right: 2 }, ProgressLocation: { Notification: 15 },
      Diagnostic: class { public constructor(public range: unknown, public message: string, public severity: number) {} },
      EventEmitter: class { public event = () => none; public fire(): void { /* no listeners */ } public dispose(): void { /* nothing */ } },
      TreeItem: class {}, ThemeIcon: class {}, TreeItemCollapsibleState: { None: 0 },
      CodeActionKind: { QuickFix: 'quickfix' },
      Range: class { public constructor(public a: number, public b: number, public c: number, public d: number) {} },
      Uri: { file: (p: string) => ({ toString: () => p }), joinPath: () => uri }
    };
    Module._load = function (name: string, ...rest: unknown[]) {
      return name === 'vscode' ? explicit : originalLoad.call(this, name, ...rest);
    };
    for (const key of Object.keys(require.cache).filter((k) => /[\\/]out[\\/](?!test)/.test(k))) {
      delete require.cache[key];
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const extension = require('../../extension');
    extension.activate({
      subscriptions: [], extensionUri: uri,
      secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async () => undefined },
      workspaceState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } }
    }, explicit);

    try {
      await commands.get('schemaAI.analyzeSelection')?.();
      await wait(() => ((state.get('schemaAI.auditHistory') as unknown[]) ?? []).length === 1);
      await commands.get('schemaAI.explainRiskWithAI')?.();
      await wait(() => shown.some((m) => m.includes('Generated text.')));
    } finally {
      extension.deactivate();
    }

    assert.strictEqual(requests.length, 1);
    const context = JSON.parse(requests[0].messages[1].content);
    assert.strictEqual(context.projectLicense, 'Apache-2.0');
    assert.strictEqual(context.detectedLicense, 'GPL-3.0');
    assert.ok(context.code.includes('compute_checksum'), 'the model needs the code');
    assert.ok(!JSON.stringify(requests).includes('secret-project'), 'the path of the file is private');
  });
});
