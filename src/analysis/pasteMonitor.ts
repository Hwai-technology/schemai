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
/** A reported paste: the clipboard text, the lines it covers and when. */
interface LastPaste {
  readonly clipboard: string;
  readonly range: vscode.Range;
  readonly at: number;
}

const isBefore = (a: vscode.Position, b: vscode.Position): boolean =>
  a.line < b.line || (a.line === b.line && a.character < b.character);

export class PasteMonitor {
  /** How long after a paste its follow-up change events are recognised as part of it. */
  private static readonly FOLLOW_UP_WINDOW_MS = 2_000;

  private readonly clipboard: ClipboardReader;
  private readonly onPaste: PasteHandler;
  private readonly isAutoAnalyzeEnabled?: AutoAnalyzeGate;
  private readonly createRange: RangeFactory;
  private readonly now: () => number;
  /** Last paste reported per document (uri.toString()), to recognise its follow-up change events. */
  private readonly lastPastes = new Map<string, LastPaste>();

  constructor(
    clipboard: ClipboardReader,
    onPaste: PasteHandler,
    isAutoAnalyzeEnabled?: AutoAnalyzeGate,
    createRange?: RangeFactory,
    now: () => number = Date.now
  ) {
    this.clipboard = clipboard;
    this.onPaste = onPaste;
    this.isAutoAnalyzeEnabled = isAutoAnalyzeEnabled;
    this.createRange = createRange ?? PasteMonitor.vscodeRange;
    this.now = now;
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

      const documentKey = event.document.uri.toString();

      // Ignore single-character typing
      if (insertedText.length <= 1) {
        this.lastPastes.delete(documentKey);
        continue;
      }

      const normalizedInserted = PasteMonitor.normalizeLineEndings(insertedText);
      const isExactMatch = normalizedInserted === normalizedClipboard;
      const isTrimmedMatch = normalizedInserted.trim() === normalizedClipboard.trim();
      const isStrippedMatch =
        PasteMonitor.stripIndentation(normalizedInserted) ===
        PasteMonitor.stripIndentation(normalizedClipboard);

      if (!isExactMatch && !isTrimmedMatch && !isStrippedMatch) {
        // Any other edit ends the paste: what comes next (an undo and paste again...) is new.
        this.lastPastes.delete(documentKey);
        continue;
      }

      if (this.isFollowUpOfLastPaste(documentKey, normalizedClipboard, change.range, isExactMatch)) {
        continue;
      }
      const range = this.pastedRange(change);
      this.lastPastes.set(documentKey, { clipboard: normalizedClipboard, range, at: this.now() });

      this.onPaste({
        text: insertedText,
        languageId: event.document.languageId,
        documentUri: event.document.uri,
        range
      });
    }
  }

  /**
   * True for a change event that rewrites the paste just reported in this
   * document, shortly after it and with no other edit in between: the pasted
   * lines replaced by the same code formatted differently (an editor
   * re-indenting or formatting on paste). Analysing it would only duplicate
   * the alert. Pasting the exact clipboard text again is a new paste (e.g. to
   * retry after GitHub could not be reached); a duplicate analysis of it is
   * absorbed by the queue and replaces the alert of its range.
   */
  private isFollowUpOfLastPaste(
    documentKey: string,
    clipboard: string,
    replaced: vscode.Range | undefined,
    isExactMatch: boolean
  ): boolean {
    const last = this.lastPastes.get(documentKey);
    if (isExactMatch || !last || last.clipboard !== clipboard || this.now() - last.at > PasteMonitor.FOLLOW_UP_WINDOW_MS) {
      return false;
    }
    if (!replaced?.start || !replaced.end || !last.range?.start || !last.range.end) {
      return false;
    }
    return !isBefore(replaced.start, last.range.start) && !isBefore(last.range.end, replaced.end);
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

