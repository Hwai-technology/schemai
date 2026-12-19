import type * as vscode from 'vscode';
import { register as registerDiagnosticsManager, AlertInput } from './alerts/diagnosticsManager';
import { register as registerEditorDecorator } from './alerts/editorDecorator';
import { register as registerHoverProvider } from './alerts/hoverProvider';
import { register as registerRiskCardPanel } from './alerts/riskCardPanel';
import { registerAnalysisCommands } from './analysis/commands';
import { AnalysisQueue, createPasteAnalysisHandler, QueuedAnalysisItem } from './analysis/analysisQueue';
import { CodeAnalyzer } from './analysis/codeAnalyzer';
import { PasteMonitor } from './analysis/pasteMonitor';
import { AuthManager } from './auth/authManager';
import { AuthStatusBar } from './auth/authStatusBar';
import { registerAuthCommands } from './auth/commands';
import { SettingsManager } from './config/settings';
import { detectWorkspaceLicense } from './config/workspaceLicense';
import { HistoryManager } from './history/historyManager';
import { HistoryStorage, HISTORY_STORAGE_KEY, IAuditRecord } from './history/historyStorage';
import { CompatibilityMatrix } from './licenses/compatibilityMatrix';
import { LicenseDetector } from './licenses/licenseDetector';
import { RiskEngine } from './licenses/riskEngine';
import { CodeCache } from './llm/codeCache';
import { removeLlmApiKey, setLlmApiKey } from './llm/llmCommands';
import { ExplanationResult, LLMProviderType, LLMService } from './llm/llmService';
import { SchemAIQuickFixProvider, IGNORE_ALERT_COMMAND } from './quickfix/codeActionProvider';
import { SecretStorageService } from './security/secretStorage';
import { TokenStore } from './security/tokens';
import type { RiskSeverity } from './types';
import { HistoryTreeProvider } from './views/historyTreeProvider';
import { SchemAISidebarViewProvider } from './views/sidebarViewProvider';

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
      explainRecord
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
      vs.commands.registerCommand('schemaAI.explainRiskWithAI', async () => {
        const records = historyManager.getRecords();
        if (records.length === 0) {
          void vs.window.showInformationMessage('SchemAI: No audit detections recorded yet to explain.');
          return;
        }
        const latest = records[records.length - 1];
        void vs.window.withProgress(
          {
            location: vs.ProgressLocation?.Notification ?? 15,
            title: `SchemAI: Analyzing ${latest.license || 'License'} Risk with AI...`
          },
          async () => {
            const explanation = await explainRecord(latest);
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
        const record = await historyManager.record(alert);
        await historyManager.markFalsePositive(record.id);
      } else {
        diagnosticsManager.clear(uri);
      }
    }
  );
  context.subscriptions.push(ignoreAlertDisposable);

  // 5. Code Analysis & Paste Monitoring
  const queue = AnalysisQueue.getInstance();

  const analyzeAndReportItem = async (item: QueuedAnalysisItem): Promise<void> => {
    if (!item.text || item.text.trim().length === 0) {
      return;
    }

    const projectLicense =
      (vs.workspace?.getConfiguration?.('schemaAI')?.get<string>('projectLicense')) || 'MIT';

    const detected = LicenseDetector.detectEmbeddedNotice(item.text);

    if (detected) {
      const compatibility = CompatibilityMatrix.evaluate(detected.spdxId, projectLicense);
      const riskAssessment = RiskEngine.evaluateRisk(
        {
          repository: detected.repository,
          url: detected.url,
          license: detected.spdxId,
          similarity: detected.similarity / 100
        },
        {
          projectLicense,
          allowedLicenses: ['MIT', 'APACHE-2.0', 'BSD-2-CLAUSE', 'BSD-3-CLAUSE', 'ISC'],
          restrictedLicenses: ['GPL-2.0', 'GPL-3.0', 'AGPL-1.0', 'AGPL-3.0', 'SSPL']
        }
      );

      const severity: RiskSeverity =
        riskAssessment.riskLevel === 'high'
          ? 'high'
          : compatibility.riskLevel === 'manual-review'
          ? 'medium'
          : 'low';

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

      if (uri && range) {
        const alert: AlertInput = {
          uri,
          range,
          severity,
          license: detected.spdxId,
          sourceRepo: detected.repository,
          reason: riskAssessment.reason,
          sourceUrl: detected.url,
          similarity: detected.similarity / 100
        };

        if (severity !== 'low') {
          diagnosticsManager.report(alert);

          const activeEditor = vs.window.activeTextEditor;
          if (activeEditor && activeEditor.document.uri.toString() === uri.toString()) {
            editorDecorator.apply(activeEditor, [alert]);
          }
          hoverProvider.update(uri, [alert]);
        }

        const record = await historyManager.record(alert);
        analysedCode.remember(record.id, item.text);
        sidebarProvider?.updateView();

        if (severity === 'high' || severity === 'medium') {
          const selection = await vs.window.showWarningMessage(
            `[SchemAI] ${severity.toUpperCase()} License Risk: ${detected.spdxId} detected! ${riskAssessment.reason}`,
            '🤖 Explain with AI',
            '👁️ View Risk Card',
            '🛡️ Ignore Alert'
          );

          if (selection === '🤖 Explain with AI') {
            void vs.commands.executeCommand('schemaAI.explainRiskWithAI');
          } else if (selection === '👁️ View Risk Card') {
            riskCardPanel.show(
              {
                license: { name: detected.spdxId, spdxId: detected.spdxId },
                severity,
                reason: riskAssessment.reason,
                match: {
                  repository: detected.repository,
                  url: detected.url,
                  path: '',
                  similarity: detected.similarity / 100
                }
              },
              {
                text: item.text,
                languageId: item.languageId || 'plaintext',
                uri,
                range
              }
            );
          } else if (selection === '🛡️ Ignore Alert') {
            await historyManager.markFalsePositive(record.id);
            diagnosticsManager.clear(uri);
            sidebarProvider?.updateView();
          }
        } else if (item.isManual) {
          void vs.window.showInformationMessage(
            `SchemAI: Code analyzed — ${detected.spdxId} is compatible with project license (${projectLicense}).`
          );
        }
      }
    } else if (item.isManual) {
      void vs.window.showInformationMessage(
        `SchemAI: Code analyzed — No restricted license notices detected. Code is compatible with project (${projectLicense}).`
      );
    }
  };

  queue.setWorker(async (item) => {
    await analyzeAndReportItem(item);
  });

  const pasteHandler = createPasteAnalysisHandler(queue, (text) => CodeAnalyzer.generateFingerprint(text));

  const isAutoAnalyze = () => {
    if (!vs.workspace?.getConfiguration) {
      return true;
    }
    const cfg = vs.workspace.getConfiguration('schemaAI');
    return SettingsManager.isAutoAnalyzeEnabled(cfg);
  };

  const pasteMonitor = new PasteMonitor(
    vs.env.clipboard,
    pasteHandler,
    isAutoAnalyze
  );
  pasteMonitor.register(context, vs.workspace);

  const analysisDisposables = registerAnalysisCommands(
    vs.commands,
    vs.window,
    (text, metadata) => {
      const fingerprint = CodeAnalyzer.generateFingerprint(text);
      queue.enqueue(
        {
          id: `manual-${Date.now()}`,
          text,
          fingerprint,
          fingerprintHash: fingerprint,
          languageId: metadata?.languageId,
          documentUri: metadata?.uri,
          range: metadata?.range,
          isManual: true
        },
        true
      );
    },
    vs.workspace
  );
  context.subscriptions.push(...analysisDisposables);

  if (vs.commands?.registerCommand) {
    context.subscriptions.push(
      vs.commands.registerCommand('schemaAI.checkLastPasted', async () => {
        const text = await vs.env.clipboard.readText();
        if (!text || text.trim().length === 0) {
          void vs.window.showInformationMessage('SchemAI: Clipboard is empty.');
          return;
        }
        const fingerprint = CodeAnalyzer.generateFingerprint(text);
        queue.enqueue(
          {
            id: `clipboard-${Date.now()}`,
            text,
            fingerprint,
            fingerprintHash: fingerprint,
            isManual: true
          },
          true
        );
      })
    );
  }

  // 6. Workspace License Detection
  if (vs.workspace?.workspaceFolders && vs.workspace.workspaceFolders.length > 0) {
    detectWorkspaceLicense().catch(() => {
      // Non-blocking background detection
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
