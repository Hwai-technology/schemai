import type * as vscode from 'vscode';

/** One edit of a document change event (vscode.TextDocumentContentChangeEvent). */
export interface TextChange {
  readonly range: vscode.Range;
  readonly text: string;
}
