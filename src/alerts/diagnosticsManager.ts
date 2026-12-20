import type * as vscode from 'vscode';
import { defaultRangeFactory, isDeleted, RangeFactory, shiftRange, TextChange } from './rangeShift';
import type { RiskSeverity } from '../types';

// AlertInput will be mapped from RiskAssessment once COORD adds the shared types to src/types.ts.
export interface AlertInput {
  uri: vscode.Uri;
  range: vscode.Range;
  severity: RiskSeverity;
  license: string;
  sourceRepo: string;
  reason: string;
  sourceUrl?: string;
  /** Similarity with the source, from 0 to 1. */
  similarity?: number;
  /** Path of the matched file in sourceRepo; none for a license found in a header. */
  sourcePath?: string;
}

export interface DiagnosticPort {
  get(uri: vscode.Uri): readonly vscode.Diagnostic[] | undefined;
  set(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[]): void;
  delete(uri: vscode.Uri): void;
  clear(): void;
  dispose(): void;
}

export type DiagnosticBuilder = (
  range: vscode.Range,
  message: string,
  severity: number
) => vscode.Diagnostic;

/** `source` of every SchemAI diagnostic; quick fixes use it to recognise them. */
export const DIAGNOSTIC_SOURCE = 'SchemAI';

/** Finds the alert behind a reported diagnostic, e.g. to build its quick fixes. */
export interface AlertLookup {
  findAlert(uri: vscode.Uri, range: vscode.Range): AlertInput | undefined;
}

/** Same numeric values as vscode.DiagnosticSeverity. */
export const DIAGNOSTIC_SEVERITY = {
  Error: 0,
  Warning: 1,
  Information: 2
} as const;

const SEVERITY_BY_RISK: Record<RiskSeverity, number | undefined> = {
  critical: DIAGNOSTIC_SEVERITY.Error,
  high: DIAGNOSTIC_SEVERITY.Error,
  medium: DIAGNOSTIC_SEVERITY.Warning,
  low: DIAGNOSTIC_SEVERITY.Information,
  none: undefined
};

const samePosition = (a: vscode.Position, b: vscode.Position): boolean =>
  a.line === b.line && a.character === b.character;

const isBefore = (a: vscode.Position, b: vscode.Position): boolean =>
  a.line < b.line || (a.line === b.line && a.character < b.character);

/** True when the ranges share at least one character, or are the very same range. */
export const rangesOverlap = (a: vscode.Range, b: vscode.Range): boolean =>
  (samePosition(a.start, b.start) && samePosition(a.end, b.end)) ||
  (isBefore(a.start, b.end) && isBefore(b.start, a.end));

/** Same document, same range, same source and license: the same alert (ranges without positions never match). */
const sameAlert = (a: AlertInput, b: AlertInput): boolean =>
  Boolean(a.range?.start && a.range?.end && b.range?.start && b.range?.end) &&
  a.uri.toString() === b.uri.toString() &&
  samePosition(a.range.start, b.range.start) &&
  samePosition(a.range.end, b.range.end) &&
  a.sourceRepo === b.sourceRepo &&
  a.license === b.license;

const buildMessage = (alert: AlertInput): string =>
  `[SchemAI] ${alert.severity.toUpperCase()}: ${alert.reason}` +
  ` — License: ${alert.license} — Source: ${alert.sourceRepo}`;

/**
 * Publishes license risk alerts to the Problems panel through a diagnostic collection.
 */
export class DiagnosticsManager implements AlertLookup {
  private readonly collection: DiagnosticPort;
  private readonly build: DiagnosticBuilder;
  /** Reported alerts by document (uri.toString()), so quick fixes can read their data. */
  private readonly alertsByDocument = new Map<string, AlertInput[]>();

  constructor(
    collection: DiagnosticPort,
    build: DiagnosticBuilder,
    private readonly createRange: RangeFactory = defaultRangeFactory
  ) {
    this.collection = collection;
    this.build = build;
  }

  public static create(): DiagnosticsManager {
    // Loaded lazily because the real `vscode` module is only available inside the extension host.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vs = require('vscode') as typeof vscode;
    return new DiagnosticsManager(
      vs.languages.createDiagnosticCollection('schemai'),
      (range, message, severity) => {
        const diagnostic = new vs.Diagnostic(range, message, severity);
        diagnostic.source = DIAGNOSTIC_SOURCE;
        return diagnostic;
      }
    );
  }

  public report(alert: AlertInput): void {
    const severity = SEVERITY_BY_RISK[alert.severity];
    if (severity === undefined) {
      return;
    }

    // The same alert reported again (the same code analysed again, a restore while it is shown)
    // replaces the one shown: one alert never gives two diagnostics.
    const alerts = [...this.getAlerts(alert.uri).filter((shown) => !sameAlert(shown, alert)), alert];
    this.alertsByDocument.set(alert.uri.toString(), alerts);
    this.collection.set(
      alert.uri,
      alerts.map((shown) => this.build(shown.range, buildMessage(shown), SEVERITY_BY_RISK[shown.severity] as number))
    );
  }

  /**
   * Moves the alerts of a document with an edit (lines inserted or removed
   * above them), so later overlap checks (clearRange) use where the code is
   * now. VS Code moves the drawn diagnostics itself; they are set again with
   * the new ranges so both agree.
   */
  public shiftRanges(uri: vscode.Uri, changes: readonly TextChange[]): boolean {
    let moved = false;
    const alerts = this.getAlerts(uri).flatMap((alert) => {
      const range = shiftRange(alert.range, changes, this.createRange);
      if (!range) {
        return alert;
      }
      moved = true;
      return isDeleted(range) ? [] : { ...alert, range };
    });
    if (moved) {
      this.alertsByDocument.set(uri.toString(), alerts);
      this.collection.set(
        uri,
        alerts.map((alert) => this.build(alert.range, buildMessage(alert), SEVERITY_BY_RISK[alert.severity] as number))
      );
    }
    return moved;
  }

  /** Matches by position: VS Code passes quick fixes a copy of the diagnostic range. */
  public findAlert(uri: vscode.Uri, range: vscode.Range): AlertInput | undefined {
    return this.alertsByDocument
      .get(uri.toString())
      ?.find((alert) => samePosition(alert.range.start, range.start) && samePosition(alert.range.end, range.end));
  }

  /** Alerts currently reported for a document, in the order they were reported. */
  public getAlerts(uri: vscode.Uri): AlertInput[] {
    return [...(this.alertsByDocument.get(uri.toString()) ?? [])];
  }

  /**
   * Removes the alerts that overlap `range` (e.g. the code that was just
   * analysed again) and keeps every other alert of the document.
   */
  public clearRange(uri: vscode.Uri, range: vscode.Range): void {
    const remaining = this.getAlerts(uri).filter((alert) => !rangesOverlap(alert.range, range));
    if (remaining.length === 0) {
      this.clear(uri);
      return;
    }

    this.alertsByDocument.set(uri.toString(), remaining);
    this.collection.set(
      uri,
      remaining.map((alert) => this.build(alert.range, buildMessage(alert), SEVERITY_BY_RISK[alert.severity] as number))
    );
  }

  public clear(uri: vscode.Uri): void {
    this.collection.delete(uri);
    this.alertsByDocument.delete(uri.toString());
  }

  public clearAll(): void {
    this.collection.clear();
    this.alertsByDocument.clear();
  }

  public dispose(): void {
    this.collection.dispose();
  }
}

export function register(context: vscode.ExtensionContext): DiagnosticsManager {
  const manager = DiagnosticsManager.create();
  context.subscriptions.push(manager);
  return manager;
}
