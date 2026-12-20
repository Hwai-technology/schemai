import type * as vscode from 'vscode';
import { defaultRangeFactory, isDeleted, RangeFactory, shiftRange, TextChange } from '../alerts/rangeShift';
import { rangesOverlap } from '../alerts/diagnosticsManager';
import type { AlertInput, DiagnosticsManager } from '../alerts/diagnosticsManager';
import type { HistoryStorage, IAuditRecord } from './historyStorage';

/** The alerts API (`src/alerts/`) used to show and hide diagnostics. */
export type AlertsPort = Pick<DiagnosticsManager, 'report' | 'clear'>;

/**
 * Keeps the audit history of alerts and lets the user mark them as reviewed or false positive.
 */
export class HistoryManager {
  /** Alerts reported in this session that are still shown, by record id. */
  private readonly activeAlerts = new Map<string, AlertInput>();
  /** Alerts marked as false positive in this session, kept so they can be shown again on restore. */
  private readonly ignoredAlerts = new Map<string, AlertInput>();
  /** Listeners notified when the history changes. */
  private readonly changeListeners: Array<() => void> = [];

  constructor(
    private readonly storage: HistoryStorage,
    private readonly alerts: AlertsPort,
    private readonly createRange: RangeFactory = defaultRangeFactory
  ) {}

  public onHistoryChanged(listener: () => void): vscode.Disposable {
    this.changeListeners.push(listener);
    return {
      dispose: () => {
        const index = this.changeListeners.indexOf(listener);
        if (index >= 0) {
          this.changeListeners.splice(index, 1);
        }
      }
    };
  }

  private notifyHistoryChanged(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // Safe error handling for UI listener callbacks
      }
    }
  }

  /** Adds a reported alert to the history as pending. */
  public async record(alert: AlertInput): Promise<IAuditRecord> {
    const record: IAuditRecord = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
      filePath: alert.uri.toString(),
      sourceUrl: alert.sourceRepo,
      license: alert.license,
      riskLevel: alert.severity,
      reason: alert.reason,
      reviewStatus: 'PENDING',
      similarity: alert.similarity,
      sourcePath: alert.sourcePath,
      sourceLink: alert.sourceUrl
    };
    await this.storage.add(record);
    this.activeAlerts.set(record.id, alert);
    this.notifyHistoryChanged();
    return record;
  }

  /**
   * Moves the remembered alerts (shown and ignored) of a document with an
   * edit, so releaseRange, redraws and restores use where the code is now.
   */
  public shiftRanges(uri: vscode.Uri, changes: readonly TextChange[]): void {
    for (const alerts of [this.activeAlerts, this.ignoredAlerts]) {
      for (const [id, alert] of alerts) {
        if (alert.uri.toString() !== uri.toString()) {
          continue;
        }
        const range = shiftRange(alert.range, changes, this.createRange);
        if (range && isDeleted(range)) {
          alerts.delete(id);
        } else if (range) {
          alerts.set(id, { ...alert, range });
        }
      }
    }
  }

  public getRecords(): IAuditRecord[] {
    return this.storage.getAll();
  }

  /** The user has seen the alert and it is a real risk: persist the flag, keep the diagnostic. */
  public async markReviewed(id: string): Promise<boolean> {
    const updated = await this.storage.update(id, { reviewStatus: 'REVIEWED' });
    if (updated) {
      this.notifyHistoryChanged();
    }
    return updated;
  }

  /** The alert is wrong: persist it and remove its diagnostic, keeping the other alerts of the document. */
  public async markFalsePositive(id: string): Promise<boolean> {
    const updated = await this.storage.update(id, { reviewStatus: 'FALSE_POSITIVE' });
    const alert = this.activeAlerts.get(id);
    if (updated && alert) {
      this.activeAlerts.delete(id);
      this.ignoredAlerts.set(id, alert);
      this.redrawDocument(alert.uri);
    }
    if (updated) {
      this.notifyHistoryChanged();
    }
    return updated;
  }

  /** Alerts the user marked as false positive (also those from previous sessions). */
  public getIgnored(): IAuditRecord[] {
    return this.getRecords().filter((record) => record.reviewStatus === 'FALSE_POSITIVE');
  }

  /**
   * Forgets the active and ignored alerts of a range that was analysed again:
   * neither a later redraw nor a restore may bring them back onto the new
   * code. Their records stay in the audit history (a restore still sets the
   * record pending, like an alert ignored in a previous session).
   */
  public releaseRange(uri: vscode.Uri, range: vscode.Range): void {
    // Ignored alerts too: restoring one later must not put it back on the new code.
    for (const alerts of [this.activeAlerts, this.ignoredAlerts]) {
      for (const [id, alert] of alerts) {
        if (alert.uri.toString() === uri.toString() && rangesOverlap(alert.range, range)) {
          alerts.delete(id);
        }
      }
    }
  }

  /** True when the document has an alert from `sourceRepo` in the history, shown or ignored. */
  public hasAlertFrom(uri: vscode.Uri, sourceRepo: string): boolean {
    return [...this.activeAlerts.values(), ...this.ignoredAlerts.values()].some(
      (alert) => alert.uri.toString() === uri.toString() && alert.sourceRepo === sourceRepo
    );
  }

  /** Ids of the active alerts shown exactly at `range` of `uri` (the alert a quick fix acts on). */
  public activeRecordIdsAt(uri: vscode.Uri, range: vscode.Range): string[] {
    const same = (a: vscode.Position, b: vscode.Position) => a.line === b.line && a.character === b.character;
    return [...this.activeAlerts]
      .filter(([, alert]) => alert.uri.toString() === uri.toString() && same(alert.range.start, range.start) && same(alert.range.end, range.end))
      .map(([id]) => id);
  }

  /**
   * Undoes a false positive: the record is pending again and its diagnostic is shown again.
   * Returns `false` (and changes nothing) if the alert is not ignored.
   *
   * An alert ignored in a previous session has no live document data any more, so only its
   * status changes; the diagnostic comes back the next time that code is analysed.
   */
  public async restore(id: string): Promise<boolean> {
    if (!this.getIgnored().some((record) => record.id === id)) {
      return false;
    }
    await this.storage.update(id, { reviewStatus: 'PENDING' });

    const alert = this.ignoredAlerts.get(id);
    if (alert) {
      this.ignoredAlerts.delete(id);
      this.activeAlerts.set(id, alert);
      // Same rule as redrawDocument: low findings stay in the history, never in Problems.
      if (alert.severity !== 'low') {
        this.alerts.report(alert);
      }
    }
    this.notifyHistoryChanged();
    return true;
  }

  /**
   * The alerts API can only clear a whole document, so clear it and report again
   * the alerts of that document that are still active.
   */
  private redrawDocument(uri: vscode.Uri): void {
    this.alerts.clear(uri);
    for (const alert of this.activeAlerts.values()) {
      // Low alerts are kept in the history but never shown in Problems.
      if (alert.uri.toString() === uri.toString() && alert.severity !== 'low') {
        this.alerts.report(alert);
      }
    }
  }
}
