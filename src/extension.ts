import type * as vscode from 'vscode';
import { register as registerDiagnosticsManager, AlertInput } from './alerts/diagnosticsManager';
import { register as registerEditorDecorator } from './alerts/editorDecorator';
import { register as registerHoverProvider } from './alerts/hoverProvider';
import { register as registerRiskCardPanel, riskCardFromRecord } from './alerts/riskCardPanel';
import { registerAnalysisCommands } from './analysis/commands';
import { AnalysisQueue, createPasteAnalysisHandler, DO_NOT_CACHE, QueuedAnalysisItem } from './analysis/analysisQueue';
import { CodeAnalyzer } from './analysis/codeAnalyzer';
import { CancellationTokenLike, ManualAnalysisRunner, WindowWithProgress } from './analysis/manualAnalysis';
import { PasteMonitor } from './analysis/pasteMonitor';
import { AuthManager } from './auth/authManager';
import { AuthStatusBar } from './auth/authStatusBar';
import { registerAuthCommands } from './auth/commands';
import { ConfigManager } from './config/configManager';
import { ConfigurationReader, SETTINGS_SECTION, SettingsManager } from './config/settings';
import { offerWorkspaceLicense } from './config/workspaceLicense';
import { AnalysisOutcome, AnalysisPipeline } from './core/analysisPipeline';
import { presentAnalysisStatus } from './core/analysisStatusPresenter';
import { HistoryManager } from './history/historyManager';
import { HistoryStorage, HISTORY_STORAGE_KEY, IAuditRecord } from './history/historyStorage';
import { CodeCache } from './llm/codeCache';
import { removeLlmApiKey, setLlmApiKey } from './llm/llmCommands';
import { ExplanationResult, LLMProviderType, LLMService } from './llm/llmService';
import { createNodeHttpRequester } from './network/httpRequester';
import { RateLimitHandler } from './network/rateLimitHandler';
import { SchemAIQuickFixProvider, IGNORE_ALERT_COMMAND } from './quickfix/codeActionProvider';
import { GitHubSearchClient } from './search/githubSearchClient';
import { SecretStorageService } from './security/secretStorage';
import { TokenStore } from './security/tokens';
import type { RiskSeverity } from './types';
import { HistoryTreeProvider } from './views/historyTreeProvider';
import { SchemAISidebarViewProvider } from './views/sidebarViewProvider';

/** The version in the extension's package.json, read at runtime; undefined when VS Code does not give it. */
function extensionVersion(context: vscode.ExtensionContext): string | undefined {
  const version: unknown = (context as Partial<vscode.ExtensionContext>).extension?.packageJSON?.version;
  return typeof version === 'string' && version.length > 0 ? version : undefined;
}

/**
 * Extension entry point activated when VS Code starts up.
 * Coordinates feature registration and module lifecycle wiring.
 */
export function activate(context: vscode.ExtensionContext, customVscode?: typeof vscode): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const vs = customVscode ?? (require('vscode') as typeof vscode);

  // 1. Alerts & Diagnostics UI
  const diagnosticsManager = registerDiagnosticsManager(context);
  const editorDecorator = registerEditorDecorator(context);
  const hoverProvider = registerHoverProvider(context);
  const riskCardPanel = registerRiskCardPanel(context);

  // 2. Authentication & Credential Security
  const secretStorage = new SecretStorageService(context.secrets);
  const settingsSection = vs.workspace?.getConfiguration
    ? vs.workspace.getConfiguration('schemaAI')
    : { get: () => undefined, update: async () => {} };
  const tokenStore = new TokenStore(secretStorage, settingsSection);
  tokenStore.migrateLegacyGitHubToken().catch(() => {
    // Safe fallback if configuration migration fails
  });

  const authManager = new AuthManager({
    authentication: vs.authentication,
    window: vs.window
  });
  const statusBarAlignment = vs.StatusBarAlignment?.Right ?? 2;
  const statusItem = vs.window.createStatusBarItem(statusBarAlignment, 100);
  const authStatusBar = new AuthStatusBar(statusItem, authManager, vs.authentication);
  context.subscriptions.push(authStatusBar);

  const authDisposables = registerAuthCommands(vs.commands, authManager);
  context.subscriptions.push(...authDisposables);

  if (vs.commands?.registerCommand) {
    context.subscriptions.push(
      vs.commands.registerCommand('schemaAI.manageAccount', async () => {
        const session = await authManager.getCurrentSession();
        if (session) {
          const userLabel = session.account?.label || 'GitHub User';
          const action = await vs.window.showInformationMessage(
            `Signed in as GitHub user: ${userLabel}`,
            'Sign Out'
          );
          if (action === 'Sign Out') {
            authManager.signOut();
          }
        } else {
          await authManager.signIn();
        }
      })
    );
  }

  // 3. History Management, LLM Service & Sidebar Views
  const historyStorage = new HistoryStorage(context.workspaceState);
  const historyManager = new HistoryManager(historyStorage, diagnosticsManager);
  const llmService = new LLMService(secretStorage);
  const analysedCode = new CodeCache();
  const explainRecord = (record: IAuditRecord): Promise<ExplanationResult> =>
    llmService.explainRisk(
      analysedCode.get(record.id),
      record.license ?? '',
      vs.workspace?.getConfiguration
        ? SettingsManager.getProjectLicense(vs.workspace.getConfiguration('schemaAI'))
        : undefined
    );

  const keyCommandDeps = { window: vs.window, secrets: secretStorage };

  let sidebarProvider: SchemAISidebarViewProvider | undefined;
  if (vs.window?.registerWebviewViewProvider) {
    sidebarProvider = new SchemAISidebarViewProvider(
      historyManager,
      llmService,
      context.extensionUri,
      explainRecord,
      (record) => {
        // The code is kept in memory only: an older record gets its card without it.
        const code = analysedCode.get(record.id);
        riskCardPanel.show(riskCardFromRecord(record), code ? { text: code } : undefined);
      },
      extensionVersion(context)
    );
    context.subscriptions.push(
      vs.window.registerWebviewViewProvider(SchemAISidebarViewProvider.viewType, sidebarProvider)
    );
  }

  if (vs.window?.registerTreeDataProvider) {
    const historyTreeProvider = new HistoryTreeProvider(historyManager);
    context.subscriptions.push(
      vs.window.registerTreeDataProvider('schemaAI.auditHistoryView', historyTreeProvider)
    );
  }

  if (vs.commands?.registerCommand) {
    context.subscriptions.push(
      vs.commands.registerCommand('schemaAI.showAuditLog', async () => {
        const records = historyManager.getRecords();
        if (records.length === 0) {
          void vs.window.showInformationMessage('SchemAI: No paste or license history recorded yet.');
        } else {
          void vs.window.showInformationMessage(`SchemAI: ${records.length} audit records in history.`);
        }
      }),
      vs.commands.registerCommand('schemaAI.clearHistory', async () => {
        await context.workspaceState.update(HISTORY_STORAGE_KEY, []);
        void vs.window.showInformationMessage('SchemAI: Audit history cleared.');
      }),
      vs.commands.registerCommand('schemaAI.markFalsePositive', async (item?: { entry?: { id: string } }) => {
        if (item?.entry?.id) {
          await historyManager.markFalsePositive(item.entry.id);
          void vs.window.showInformationMessage('SchemAI: Alert marked as false positive.');
        }
      }),
      // HU-13 T2: undo a false positive, from the history view (inline) or the Command Palette.
      vs.commands.registerCommand('schemaAI.restoreAlert', async (item?: { entry?: { id: string } }) => {
        let id = item?.entry?.id;
        if (!id) {
          const ignored = historyManager.getIgnored();
          if (ignored.length === 0) {
            void vs.window.showInformationMessage('SchemAI: There are no ignored alerts to restore.');
            return;
          }
          const picked = await vs.window.showQuickPick(
            ignored.map((record) => ({
              label: `[${record.license || 'UNKNOWN'}] ${record.filePath.split(/[/\\]/).pop() || record.filePath}`,
              description: record.sourceUrl,
              detail: record.reason,
              id: record.id
            })),
            { placeHolder: 'Select the ignored alert to restore' }
          );
          id = picked?.id;
        }
        if (id && (await historyManager.restore(id))) {
          void vs.window.showInformationMessage('SchemAI: Alert restored.');
        }
      }),
      // `recordId` comes from a risk warning; menus pass a Uri and the palette nothing.
      vs.commands.registerCommand('schemaAI.explainRiskWithAI', async (recordId?: unknown) => {
        const records = historyManager.getRecords();
        if (records.length === 0) {
          void vs.window.showInformationMessage('SchemAI: No audit detections recorded yet to explain.');
          return;
        }
        const record = records.find((r) => r.id === recordId) ?? records[records.length - 1];
        void vs.window.withProgress(
          {
            location: vs.ProgressLocation?.Notification ?? 15,
            title: `SchemAI: Analyzing ${record.license || 'License'} Risk with AI...`
          },
          async () => {
            const explanation = await explainRecord(record);
            if (sidebarProvider) {
              (sidebarProvider as any).currentExplanation = explanation;
              sidebarProvider.updateView();
              void vs.commands?.executeCommand?.('schemaAI.sidebarView.focus');
            }
            void vs.window.showInformationMessage(
              `SchemAI AI Explanation [${explanation.provider}]:\n\n${explanation.text}`
            );
          }
        );
      }),
      vs.commands.registerCommand('schemaAI.switchLLMProvider', async () => {
        if (!vs.window?.showQuickPick) {
          return;
        }
        const choice = await vs.window.showQuickPick(
          [
            {
              label: '$(server) Local LLM (Ollama)',
              description: 'http://localhost:11434 - No API key needed, offline friendly',
              provider: 'local',
              endpoint: 'http://localhost:11434/v1/chat/completions',
              model: 'llama3'
            },
            {
              label: '$(server-process) Local LLM (LM Studio)',
              description: 'http://localhost:1234 - Local desktop model',
              provider: 'local',
              endpoint: 'http://localhost:1234/v1/chat/completions',
              model: 'local-model'
            },
            {
              label: '$(cloud) DeepSeek',
              description: 'api.deepseek.com - Needs an API key. A fragment of your code is sent to servers in China',
              provider: 'deepseek',
              endpoint: 'https://api.deepseek.com/chat/completions',
              model: 'deepseek-flash'
            },
            {
              label: '$(cloud) OpenAI Cloud API',
              description: 'api.openai.com - Needs an API key. A fragment of your code is sent to OpenAI',
              provider: 'openai',
              endpoint: 'https://api.openai.com/v1/chat/completions',
              model: 'gpt-4o-mini'
            },
            {
              label: '$(gear) Custom Endpoint',
              description: 'Specify your own custom LLM server URL',
              provider: 'custom',
              endpoint: 'http://localhost:8000/v1/chat/completions',
              model: 'custom'
            }
          ],
          { placeHolder: 'Select AI / LLM Provider for License Explanations' }
        );

        if (choice && vs.workspace?.getConfiguration) {
          const cfg = vs.workspace.getConfiguration('schemaAI');
          await cfg.update('llmProvider', choice.provider, true);
          await cfg.update('llmEndpoint', choice.endpoint, true);
          await cfg.update('llmModel', choice.model, true);
          void vs.window.showInformationMessage(
            `SchemAI: AI provider updated to ${choice.label} (${choice.model}).`
          );
          sidebarProvider?.updateView();
          if (await llmService.needsApiKey(choice.provider as LLMProviderType)) {
            await setLlmApiKey(choice.provider as LLMProviderType, keyCommandDeps);
          }
        }
      }),
      vs.commands.registerCommand('schemaAI.setLlmApiKey', () =>
        setLlmApiKey(llmService.readConfig().provider, keyCommandDeps)
      ),
      vs.commands.registerCommand('schemaAI.removeLlmApiKey', () =>
        removeLlmApiKey(llmService.readConfig().provider, keyCommandDeps)
      )
    );
  }

  // 4. QuickFix Provider and Ignore Command
  const quickFixProvider = new SchemAIQuickFixProvider(vs as any, diagnosticsManager);
  quickFixProvider.register(context);

  const ignoreAlertDisposable = vs.commands.registerCommand(
    IGNORE_ALERT_COMMAND,
    async (uri: vscode.Uri, range: vscode.Range) => {
      const alert = diagnosticsManager.findAlert(uri, range);
      if (alert) {
        // Ignore the alert's own record(s): a new record would leave the original one
        // active, and the redraw would show the alert again.
        const ids = historyManager.activeRecordIdsAt(uri, range);
        if (ids.length === 0) {
          ids.push((await historyManager.record(alert)).id);
        }
        for (const id of ids) {
          await historyManager.markFalsePositive(id);
        }
      } else {
        diagnosticsManager.clear(uri);
      }
      refreshAlertViews(uri);
      sidebarProvider?.updateView();
    }
  );
  context.subscriptions.push(ignoreAlertDisposable);

  // 5. Code Analysis & Paste Monitoring
  const queue = AnalysisQueue.getInstance();

  // Settings are read on every analysis, so changes apply without reloading the window.
  const schemaConfig = (): ConfigurationReader =>
    vs.workspace?.getConfiguration
      ? vs.workspace.getConfiguration(SETTINGS_SECTION)
      : { get: <T>(_key: string, defaultValue?: T) => defaultValue } as ConfigurationReader;

  // HU-04 T3: settings apply without restarting. The pipeline reads them on every analysis;
  // results cached under the old settings (threshold, policy, minimum size) are dropped.
  if (typeof vs.workspace?.onDidChangeConfiguration === 'function') {
    context.subscriptions.push(
      SettingsManager.watch(vs.workspace, schemaConfig, () => queue.clearCache())
    );
  }

  const searchClient = new GitHubSearchClient(
    () => authManager.getAccessToken(),
    undefined,
    createNodeHttpRequester()
  );
  const pipeline = new AnalysisPipeline({
    search: searchClient,
    getPolicy: () => ConfigManager.getPolicy(schemaConfig()),
    getThreshold: () => SettingsManager.getSimilarityThreshold(schemaConfig()),
    getMinLines: () => SettingsManager.getMinFragmentLines(schemaConfig()),
    getToken: () => authManager.getAccessToken(),
    rateLimit: new RateLimitHandler()
  });

  /** Document and range the analysed code belongs to. */
  const locate = (item: QueuedAnalysisItem): { uri?: vscode.Uri; range?: vscode.Range } => {
    const uri =
      (item.documentUri as vscode.Uri) ||
      vs.window.activeTextEditor?.document.uri ||
      vs.Uri?.file?.('/unknown');

    let range = item.range as vscode.Range;
    if (!range && vs.Range) {
      if (
        vs.window.activeTextEditor?.document.uri.toString() === uri?.toString() &&
        vs.window.activeTextEditor.selection &&
        !vs.window.activeTextEditor.selection.isEmpty
      ) {
        range = vs.window.activeTextEditor.selection;
      } else {
        const lineCount = Math.max(1, item.text.split('\n').length);
        range = new vs.Range(0, 0, Math.min(lineCount, 5), 0);
      }
    }
    return { uri, range };
  };

  /** Redraws the underline and hover of a document from the alerts it still has. */
  const refreshAlertViews = (uri: vscode.Uri): void => {
    const alerts = diagnosticsManager.getAlerts(uri);
    hoverProvider.update(uri, alerts);
    const activeEditor = vs.window.activeTextEditor;
    if (activeEditor && activeEditor.document.uri.toString() === uri.toString()) {
      editorDecorator.apply(activeEditor, alerts);
    }
  };

  const SEVERITY_ORDER: Record<RiskSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1, none: 0 };

  /** Offers the follow-up actions for a risky alert without blocking the analysis queue. */
  const notifyRisk = (alert: AlertInput, recordId: string, item: QueuedAnalysisItem): void => {
    const similarity = alert.similarity !== undefined ? `, ${Math.round(alert.similarity * 100)}% similar` : '';
    void Promise.resolve(
      vs.window.showWarningMessage(
        `[SchemAI] ${alert.severity.toUpperCase()} License Risk: ${alert.license} code from ${alert.sourceRepo}${similarity}. ${alert.reason}`,
        '🤖 Explain with AI',
        '👁️ View Risk Card',
        '🛡️ Ignore Alert'
      )
    ).then(async (selection) => {
      if (selection === '🤖 Explain with AI') {
        void vs.commands.executeCommand('schemaAI.explainRiskWithAI', recordId);
      } else if (selection === '👁️ View Risk Card') {
        riskCardPanel.show(
          {
            license: { name: alert.license, spdxId: alert.license },
            severity: alert.severity,
            reason: alert.reason,
            match: {
              repository: alert.sourceRepo,
              url: alert.sourceUrl ?? '',
              path: alert.sourcePath ?? '',
              similarity: alert.similarity ?? 0
            }
          },
          { text: item.text }
        );
      } else if (selection === '🛡️ Ignore Alert') {
        await historyManager.markFalsePositive(recordId);
        refreshAlertViews(alert.uri);
        sidebarProvider?.updateView();
      }
    }, () => undefined);
  };

  /**
   * Analyses one queued item through the search pipeline and reports the result.
   * Returns DO_NOT_CACHE when the code was not really checked (signed out,
   * offline, rate limited, too short) so the same code is analysed again later.
   */
  const analyzeAndReportItem = async (
    item: QueuedAnalysisItem,
    options: { ignoreMinLines?: boolean; token?: CancellationTokenLike; retry?: () => void } = {}
  ): Promise<unknown> => {
    if (!item.text || item.text.trim().length === 0) {
      return DO_NOT_CACHE;
    }

    // Resolved before the search, so switching files meanwhile cannot move the alert.
    const { uri, range } = locate(item);
    const outcome = await pipeline.analyze(item.text, item.languageId || 'plaintext', {
      ignoreMinLines: options.ignoreMinLines
    });
    if (options.token?.isCancellationRequested) {
      // The user cancelled while GitHub was being searched: report nothing.
      return DO_NOT_CACHE;
    }
    const proceed = presentAnalysisStatus(
      outcome,
      { window: vs.window, commands: vs.commands },
      {
        isManual: item.isManual === true,
        minLines: SettingsManager.getMinFragmentLines(schemaConfig()),
        retry: options.retry ?? (() => queue.enqueue({ ...item, id: `${item.id}-retry` }, true))
      }
    );
    if (!proceed) {
      return DO_NOT_CACHE;
    }

    if (uri && range) {
      await reportFindings(item, outcome, uri, range);
    }
    return outcome;
  };

  /**
   * Shows the findings of an analysis at `range` of `uri`: Problems, underline,
   * hover, audit history and one notification for the most severe alert.
   */
  const reportFindings = async (
    item: QueuedAnalysisItem,
    outcome: AnalysisOutcome,
    uri: vscode.Uri,
    range: vscode.Range
  ): Promise<void> => {
    // A new analysis of this range replaces its previous alerts; other ranges keep theirs.
    diagnosticsManager.clearRange(uri, range);
    historyManager.releaseRange(uri, range);
    const found: AlertInput[] = outcome.findings.map((finding) => ({ ...finding, uri, range }));
    // The pipeline gives one finding per source repo. Analyze File covers the whole document,
    // so a source it already has an alert from (e.g. from the paste that brought the code in,
    // shown or ignored) is the same code: it gets no second alert (uri + range + source repo).
    const wholeDocument = item.isManual === true && !item.range;
    const alerts = wholeDocument
      ? found.filter((alert) => !historyManager.hasAlertFrom(uri, alert.sourceRepo))
      : found;
    for (const alert of alerts) {
      if (alert.severity !== 'low') {
        diagnosticsManager.report(alert);
      }
    }
    refreshAlertViews(uri);

    if (found.length === 0) {
      if (item.isManual) {
        const threshold = Math.round(SettingsManager.getSimilarityThreshold(schemaConfig()) * 100);
        void vs.window.showInformationMessage(
          `SchemAI: Code analyzed — no public GitHub source found with at least ${threshold}% similarity.`
        );
      }
      return;
    }
    if (alerts.length === 0) {
      const sources = found.map((alert) => `${alert.license} (${alert.sourceRepo})`).join(', ');
      void vs.window.showInformationMessage(
        `SchemAI: Code analyzed — ${sources} is already reported for this file; see Problems or the SchemAI history.`
      );
      return;
    }

    const records = [];
    for (const alert of alerts) {
      const record = await historyManager.record(alert);
      analysedCode.remember(record.id, item.text);
      records.push(record);
    }
    sidebarProvider?.updateView();

    let top = 0;
    alerts.forEach((alert, index) => {
      if (SEVERITY_ORDER[alert.severity] > SEVERITY_ORDER[alerts[top].severity]) {
        top = index;
      }
    });

    const topAlert = alerts[top];
    if (topAlert.severity === 'high' || topAlert.severity === 'medium' || topAlert.severity === 'critical') {
      notifyRisk(topAlert, records[top].id, item);
    } else if (item.isManual) {
      const projectLicense = SettingsManager.getProjectLicense(schemaConfig());
      void vs.window.showInformationMessage(
        `SchemAI: Code analyzed — ${topAlert.license} (${topAlert.sourceRepo}) is compatible with the project license (${projectLicense}).`
      );
    }
  };

  queue.setWorker((item) => analyzeAndReportItem(item));
  // The same code pasted elsewhere reuses the cached result (no new GitHub search),
  // but its alerts belong to the new document and range.
  queue.setCachedResultHandler(async (item, cached) => {
    const outcome = cached as AnalysisOutcome | undefined;
    const { uri, range } = locate(item);
    if (outcome?.status === 'ok' && uri && range) {
      await reportFindings(item, outcome, uri, range);
    }
  });

  const pasteHandler = createPasteAnalysisHandler(queue, (text) => CodeAnalyzer.generateFingerprint(text));

  const isAutoAnalyze = () => {
    if (!vs.workspace?.getConfiguration) {
      return true;
    }
    const cfg = vs.workspace.getConfiguration('schemaAI');
    return SettingsManager.isAutoAnalyzeEnabled(cfg);
  };

  // Alerts follow their code: lines inserted or removed above an alert move it, so a later
  // paste or analysis compares against where the code is now. Registered before the paste
  // monitor, so a paste is placed after the alerts below it have moved.
  if (typeof vs.workspace?.onDidChangeTextDocument === 'function') {
    context.subscriptions.push(
      vs.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length === 0) {
          return;
        }
        historyManager.shiftRanges(event.document.uri, event.contentChanges);
        if (diagnosticsManager.shiftRanges(event.document.uri, event.contentChanges)) {
          refreshAlertViews(event.document.uri);
        }
      })
    );
  }

  const pasteMonitor = new PasteMonitor(
    vs.env.clipboard,
    pasteHandler,
    isAutoAnalyze,
    (startLine, startCharacter, endLine, endCharacter) => new vs.Range(startLine, startCharacter, endLine, endCharacter)
  );
  pasteMonitor.register(context, vs.workspace);

  // HU-06 T2: Analyze Selection / Analyze File run in a cancellable progress notification,
  // on fragments of any size.
  const manualRunner = new ManualAnalysisRunner(vs.window as unknown as WindowWithProgress);
  const runManualAnalysis = (item: QueuedAnalysisItem): Promise<unknown> =>
    manualRunner.run(
      [item.text],
      (_fragment, token) =>
        analyzeAndReportItem(item, {
          ignoreMinLines: true,
          token,
          retry: () => void runManualAnalysis(item)
        }),
      { title: item.range ? 'SchemAI: Analyzing selection...' : 'SchemAI: Analyzing file...' }
    );

  const analysisDisposables = registerAnalysisCommands(
    vs.commands,
    vs.window,
    (text, metadata) => {
      const fingerprint = CodeAnalyzer.generateFingerprint(text);
      return runManualAnalysis({
        id: `manual-${Date.now()}`,
        text,
        fingerprint,
        fingerprintHash: fingerprint,
        languageId: metadata?.languageId,
        documentUri: metadata?.uri,
        range: metadata?.range,
        isManual: true
      });
    },
    vs.workspace
  );
  context.subscriptions.push(...analysisDisposables);

  if (vs.commands?.registerCommand) {
    context.subscriptions.push(
      vs.commands.registerCommand('schemaAI.checkLastPasted', async () => {
        // Where the alert goes is decided now, before any await: the user may switch files meanwhile.
        const editor = vs.window.activeTextEditor;
        const selection = editor?.selection && !editor.selection.isEmpty ? editor.selection : undefined;

        const text = await vs.env.clipboard.readText();
        if (!text || text.trim().length === 0) {
          void vs.window.showInformationMessage('SchemAI: Clipboard is empty.');
          return;
        }
        const fingerprint = CodeAnalyzer.generateFingerprint(text);
        const item: QueuedAnalysisItem = {
          id: `clipboard-${Date.now()}`,
          text,
          fingerprint,
          fingerprintHash: fingerprint,
          isManual: true
        };
        if (editor) {
          const lineCount = Math.max(1, text.split('\n').length);
          item.documentUri = editor.document.uri;
          item.range = selection ?? (vs.Range ? new vs.Range(0, 0, Math.min(lineCount, 5), 0) : undefined);
        }
        queue.enqueue(item, true);
      })
    );
  }

  // 6. Workspace License (HU-01 T4): offer the LICENSE file of the workspace as the project license
  if (vs.workspace?.workspaceFolders && vs.workspace.workspaceFolders.length > 0 && vs.workspace.fs) {
    offerWorkspaceLicense(
      {
        workspaceFolders: vs.workspace.workspaceFolders,
        fs: vs.workspace.fs,
        joinPath: (root, name) => vs.Uri.joinPath(root as vscode.Uri, name)
      },
      {
        window: vs.window,
        configuration: vs.workspace.getConfiguration(SETTINGS_SECTION),
        target: vs.ConfigurationTarget?.Workspace ?? 2
      },
      SettingsManager.getProjectLicense(schemaConfig()),
      context.workspaceState
    ).catch(() => {
      // Non-blocking: activation never fails because of the LICENSE file.
    });
  }
}

/**
 * Extension deactivation lifecycle hook.
 * Handles cleanup of resources when the extension is deactivated.
 */
export function deactivate(): void {
  AnalysisQueue.getInstance().dispose();
}
