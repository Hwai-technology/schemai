import type * as vscode from 'vscode';

export interface ClipboardReader {
  readText(): Thenable<string> | Promise<string>;
}

export interface DetectedPasteEvent {
  text: string;
  languageId: string;
  documentUri: vscode.Uri;
  range: vscode.Range;
}

export type PasteHandler = (paste: DetectedPasteEvent) => void;

/**
 * Decides whether automatic analysis is enabled for the current workspace.
 * Re-evaluated on every change so configuration updates apply without reload.
 */
export type AutoAnalyzeGate = () => boolean;

/** Builds a range (vscode.Range in the extension; a fake in tests). */
export type RangeFactory = (startLine: number, startCharacter: number, endLine: number, endCharacter: number) => vscode.Range;

export interface WorkspaceEventSource {
  onDidChangeTextDocument: (
    listener: (e: vscode.TextDocumentChangeEvent) => any
  ) => vscode.Disposable;
}

/**
 * Monitors editor document changes to detect multi-line clipboard paste events.
 */
export class PasteMonitor {
  private readonly clipboard: ClipboardReader;
  private readonly onPaste: PasteHandler;
  private readonly isAutoAnalyzeEnabled?: AutoAnalyzeGate;
  private readonly createRange: RangeFactory;

  constructor(
    clipboard: ClipboardReader,
    onPaste: PasteHandler,
    isAutoAnalyzeEnabled?: AutoAnalyzeGate,
    createRange?: RangeFactory,
    _now?: () => number
  ) {
    this.clipboard = clipboard;
    this.onPaste = onPaste;
    this.isAutoAnalyzeEnabled = isAutoAnalyzeEnabled;
    this.createRange = createRange ?? PasteMonitor.vscodeRange;
  }

  public register(
    context: vscode.ExtensionContext,
    workspace?: WorkspaceEventSource
  ): void {
    const ws: WorkspaceEventSource =
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      workspace ?? (require('vscode') as typeof vscode).workspace;
    const disposable = ws.onDidChangeTextDocument((event) => {
      void this.handleTextDocumentChange(event);
    });
    context.subscriptions.push(disposable);
  }

  public async handleTextDocumentChange(
    event: vscode.TextDocumentChangeEvent
  ): Promise<void> {
    if (this.isAutoAnalyzeEnabled && !this.isAutoAnalyzeEnabled()) {
      return;
    }

    if (event.contentChanges.length === 0) {
      return;
    }

    const clipboardText = await this.clipboard.readText();
    if (!clipboardText || clipboardText.trim().length === 0) {
      return;
    }

    const normalizedClipboard = PasteMonitor.normalizeLineEndings(clipboardText);

    for (const change of event.contentChanges) {
      const insertedText = change.text;

      // Ignore single-character typing
      if (insertedText.length <= 1) {
        continue;
      }

      const normalizedInserted = PasteMonitor.normalizeLineEndings(insertedText);
      const isExactMatch = normalizedInserted === normalizedClipboard;
      const isTrimmedMatch = normalizedInserted.trim() === normalizedClipboard.trim();
      const isStrippedMatch =
        PasteMonitor.stripIndentation(normalizedInserted) ===
        PasteMonitor.stripIndentation(normalizedClipboard);

      if (!isExactMatch && !isTrimmedMatch && !isStrippedMatch) {
        continue;
      }

      this.onPaste({
        text: insertedText,
        languageId: event.document.languageId,
        documentUri: event.document.uri,
        range: this.pastedRange(change)
      });
    }
  }

  /**
   * The lines the paste put in the document, from the start of its first line
   * to the end of its last one. `change.range` is the range the paste
   * replaced: an empty range at the cursor for a plain paste.
   */
  private pastedRange(change: vscode.TextDocumentContentChangeEvent): vscode.Range {
    const start = change.range?.start;
    if (!start) {
      return change.range;
    }
    const lines = PasteMonitor.normalizeLineEndings(change.text).split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') {
      // The final newline ends the last pasted line; it does not start another one.
      lines.pop();
    }
    const last = lines[lines.length - 1];
    const endLine = start.line + lines.length - 1;
    const endCharacter = lines.length === 1 ? start.character + last.length : last.length;
    return this.createRange(start.line, 0, endLine, endCharacter);
  }

  /** The real vscode.Range, loaded lazily: the `vscode` module only exists inside the extension host. */
  private static vscodeRange(startLine: number, startCharacter: number, endLine: number, endCharacter: number): vscode.Range {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Range } = require('vscode') as typeof vscode;
    return new Range(startLine, startCharacter, endLine, endCharacter);
  }

  private static normalizeLineEndings(text: string): string {
    return text.replace(/\r\n/g, '\n');
  }

  private static stripIndentation(text: string): string {
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join('\n');
  }
}

