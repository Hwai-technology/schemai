import 'mocha';
import * as assert from 'assert';
import type * as vscode from 'vscode';
import type { RiskSeverity } from '../../types';
import {
  AlertInput,
  AlertLookup,
  DiagnosticPort,
  DiagnosticsManager,
  DIAGNOSTIC_SEVERITY,
  DIAGNOSTIC_SOURCE
} from '../../alerts/diagnosticsManager';

interface FakeDiagnostic {
  range: vscode.Range;
  message: string;
  severity: number;
}

class FakeDiagnosticPort implements DiagnosticPort {
  public readonly entries = new Map<string, readonly vscode.Diagnostic[]>();

  public get(uri: vscode.Uri): readonly vscode.Diagnostic[] | undefined {
    return this.entries.get(uri.toString());
  }

  public set(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[]): void {
    this.entries.set(uri.toString(), diagnostics);
  }

  public delete(uri: vscode.Uri): void {
    this.entries.delete(uri.toString());
  }

  public clear(): void {
    this.entries.clear();
  }

  public dispose(): void {
    this.entries.clear();
  }
}

const fakeBuilder = (range: vscode.Range, message: string, severity: number): vscode.Diagnostic =>
  ({ range, message, severity } as FakeDiagnostic as unknown as vscode.Diagnostic);

const fakeUri = (path: string): vscode.Uri => ({ toString: () => path } as any);

const alert = (severity: RiskSeverity, overrides: Partial<AlertInput> = {}): AlertInput => ({
  uri: fakeUri('file:///copied.ts'),
  range: {} as any,
  severity,
  license: 'GPL-3.0',
  sourceRepo: 'torvalds/linux',
  reason: 'Copyleft license is not compatible with the project policy',
  ...overrides
});

const diagnosticsFor = (port: FakeDiagnosticPort, uri: vscode.Uri): FakeDiagnostic[] =>
  (port.get(uri) ?? []) as unknown as FakeDiagnostic[];

describe('DiagnosticsManager (HU-11 T1)', () => {
  it('reports a high risk as one Error diagnostic on exactly the given range', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const input = alert('high');

    manager.report(input);

    const diagnostics = diagnosticsFor(port, input.uri);
    assert.strictEqual(diagnostics.length, 1);
    assert.strictEqual(diagnostics[0].severity, DIAGNOSTIC_SEVERITY.Error);
    assert.strictEqual(diagnostics[0].range, input.range);
  });

  it('reports a medium risk as a Warning diagnostic', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const input = alert('medium');

    manager.report(input);

    const diagnostics = diagnosticsFor(port, input.uri);
    assert.strictEqual(diagnostics.length, 1);
    assert.strictEqual(diagnostics[0].severity, DIAGNOSTIC_SEVERITY.Warning);
  });

  it('does not create a diagnostic when the risk is none', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const input = alert('none');

    manager.report(input);

    assert.strictEqual(diagnosticsFor(port, input.uri).length, 0);
  });

  it('keeps both diagnostics when two alerts hit the same document', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const first = alert('high', { range: {} as any });
    const second = alert('medium', { range: {} as any });

    manager.report(first);
    manager.report(second);

    const diagnostics = diagnosticsFor(port, first.uri);
    assert.strictEqual(diagnostics.length, 2);
    assert.strictEqual(diagnostics[0].range, first.range);
    assert.strictEqual(diagnostics[1].range, second.range);
  });

  it('clears the diagnostics of one document and leaves other documents untouched', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const cleared = alert('high', { uri: fakeUri('file:///cleared.ts') });
    const kept = alert('high', { uri: fakeUri('file:///kept.ts') });
    manager.report(cleared);
    manager.report(kept);

    manager.clear(cleared.uri);

    assert.strictEqual(diagnosticsFor(port, cleared.uri).length, 0);
    assert.strictEqual(diagnosticsFor(port, kept.uri).length, 1);
  });

  it('includes the license and the source repository in the message', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const input = alert('critical', { license: 'AGPL-3.0', sourceRepo: 'mongodb/mongo' });

    manager.report(input);

    const [diagnostic] = diagnosticsFor(port, input.uri);
    assert.ok(diagnostic.message.includes('AGPL-3.0'), diagnostic.message);
    assert.ok(diagnostic.message.includes('mongodb/mongo'), diagnostic.message);
  });
});

/** Fake range from (startLine, 0) to (endLine, 10); VS Code hands quick fixes a copy, never the same object. */
const linesRange = (startLine: number, endLine: number): vscode.Range =>
  ({
    start: { line: startLine, character: 0 },
    end: { line: endLine, character: 10 }
  } as unknown as vscode.Range);

describe('DiagnosticsManager as AlertLookup (HU-15 T1)', () => {
  it('exposes the diagnostic source used by every SchemAI diagnostic', () => {
    assert.strictEqual(DIAGNOSTIC_SOURCE, 'SchemAI');
  });

  it('findAlert returns the alert reported for that uri and range', () => {
    const manager = new DiagnosticsManager(new FakeDiagnosticPort(), fakeBuilder);
    const input = alert('high', { range: linesRange(3, 5) });
    manager.report(input);

    const lookup: AlertLookup = manager;

    assert.strictEqual(lookup.findAlert(fakeUri('file:///copied.ts'), linesRange(3, 5)), input);
  });

  it('findAlert returns undefined for another range or another document', () => {
    const manager = new DiagnosticsManager(new FakeDiagnosticPort(), fakeBuilder);
    manager.report(alert('high', { range: linesRange(3, 5) }));

    assert.strictEqual(manager.findAlert(fakeUri('file:///copied.ts'), linesRange(4, 5)), undefined);
    assert.strictEqual(manager.findAlert(fakeUri('file:///other.ts'), linesRange(3, 5)), undefined);
  });

  it('findAlert returns undefined after clear(uri) and clearAll()', () => {
    const manager = new DiagnosticsManager(new FakeDiagnosticPort(), fakeBuilder);
    manager.report(alert('high', { range: linesRange(3, 5) }));
    manager.report(alert('high', { uri: fakeUri('file:///other.ts'), range: linesRange(1, 1) }));

    manager.clear(fakeUri('file:///copied.ts'));
    assert.strictEqual(manager.findAlert(fakeUri('file:///copied.ts'), linesRange(3, 5)), undefined);
    assert.ok(manager.findAlert(fakeUri('file:///other.ts'), linesRange(1, 1)));

    manager.clearAll();
    assert.strictEqual(manager.findAlert(fakeUri('file:///other.ts'), linesRange(1, 1)), undefined);
  });
});

describe('DiagnosticsManager: per-range clearing (HU-07 pipeline)', () => {
  const doc = fakeUri('file:///copied.ts');
  const other = fakeUri('file:///other.ts');

  it('getAlerts returns the alerts reported for a document, in order', () => {
    const manager = new DiagnosticsManager(new FakeDiagnosticPort(), fakeBuilder);
    const first = alert('high', { range: linesRange(1, 2) });
    const second = alert('medium', { range: linesRange(8, 9) });
    manager.report(first);
    manager.report(second);
    manager.report(alert('high', { uri: other, range: linesRange(1, 1) }));

    assert.deepStrictEqual(manager.getAlerts(doc), [first, second]);
    assert.deepStrictEqual(manager.getAlerts(fakeUri('file:///none.ts')), []);
  });

  it('clearRange removes only the alerts overlapping the analysed range', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const above = alert('high', { range: linesRange(1, 2), license: 'AGPL-3.0' });
    const analysed = alert('high', { range: linesRange(10, 14) });
    const below = alert('medium', { range: linesRange(20, 22), license: 'NONE' });
    manager.report(above);
    manager.report(analysed);
    manager.report(below);
    manager.report(alert('high', { uri: other, range: linesRange(10, 14) }));

    manager.clearRange(doc, linesRange(11, 12));

    assert.deepStrictEqual(manager.getAlerts(doc), [above, below]);
    const remaining = diagnosticsFor(port, doc);
    assert.strictEqual(remaining.length, 2);
    assert.ok(remaining[0].message.includes('AGPL-3.0'));
    assert.strictEqual(remaining[0].severity, DIAGNOSTIC_SEVERITY.Error);
    assert.strictEqual(remaining[1].severity, DIAGNOSTIC_SEVERITY.Warning);
    assert.strictEqual(manager.getAlerts(other).length, 1, 'other documents are untouched');
    assert.strictEqual(manager.findAlert(doc, linesRange(10, 14)), undefined);
  });

  it('clearRange keeps an alert that only touches the analysed range at its edge', () => {
    const manager = new DiagnosticsManager(new FakeDiagnosticPort(), fakeBuilder);
    const touching = alert('high', {
      range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } } as unknown as vscode.Range
    });
    manager.report(touching);

    manager.clearRange(doc, { start: { line: 5, character: 0 }, end: { line: 9, character: 0 } } as unknown as vscode.Range);

    assert.deepStrictEqual(manager.getAlerts(doc), [touching]);
  });

  it('clearRange removes an alert with exactly the same (even empty) range', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const empty = { start: { line: 3, character: 4 }, end: { line: 3, character: 4 } } as unknown as vscode.Range;
    manager.report(alert('high', { range: empty }));

    manager.clearRange(doc, empty);

    assert.deepStrictEqual(manager.getAlerts(doc), []);
    assert.strictEqual(diagnosticsFor(port, doc).length, 0);
  });
});

describe('DiagnosticsManager: one diagnostic per alert (acceptance bug 4)', () => {
  const range = (): vscode.Range =>
    ({ start: { line: 0, character: 0 }, end: { line: 38, character: 1 } } as unknown as vscode.Range);

  it('reporting the same alert again (same range, source and license) replaces it instead of adding another', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const first = alert('high', { range: range() });

    manager.report(first);
    manager.report(alert('high', { range: range() }));
    manager.report(alert('high', { range: range(), reason: 'reworded' }));

    const diagnostics = diagnosticsFor(port, first.uri);
    assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics));
    assert.ok(diagnostics[0].message.includes('reworded'), 'the latest report wins');
    assert.strictEqual(manager.getAlerts(first.uri).length, 1);
  });

  it('still keeps alerts of other ranges or other sources', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const first = alert('high', { range: range() });

    manager.report(first);
    manager.report(alert('high', { range: linesRange(50, 60) }));
    manager.report(alert('high', { range: range(), sourceRepo: 'other/source' }));

    assert.strictEqual(diagnosticsFor(port, first.uri).length, 3);
  });
});

describe('DiagnosticsManager: alerts follow the lines they cover (review #85, Malyus20)', () => {
  const at = (line: number, character: number) => ({ line, character });
  const range = (sl: number, sc: number, el: number, ec: number): vscode.Range =>
    ({ start: at(sl, sc), end: at(el, ec) } as unknown as vscode.Range);
  const change = (r: vscode.Range, text: string) => ({ range: r, text });
  const positions = (a: AlertInput) => [a.range.start.line, a.range.start.character, a.range.end.line, a.range.end.character];

  const setup = () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const input = alert('high', { range: range(9, 0, 14, 1) });
    manager.report(input);
    return { port, manager, uri: input.uri };
  };

  it('moves an alert down when lines are inserted above it, in the alerts and in Problems', () => {
    const { port, manager, uri } = setup();

    manager.shiftRanges(uri, [change(range(5, 0, 5, 0), 'a\nb\nc\nd\ne\nf\n')]);

    assert.deepStrictEqual(positions(manager.getAlerts(uri)[0]), [15, 0, 20, 1]);
    const [diagnostic] = diagnosticsFor(port, uri);
    assert.deepStrictEqual([diagnostic.range.start.line, diagnostic.range.end.line], [15, 20]);
  });

  it('moves an alert up when lines above it are deleted', () => {
    const { manager, uri } = setup();

    manager.shiftRanges(uri, [change(range(2, 0, 5, 0), '')]);

    assert.deepStrictEqual(positions(manager.getAlerts(uri)[0]), [6, 0, 11, 1]);
  });

  it('does not move an alert for edits below it or on other documents', () => {
    const { manager, uri } = setup();

    manager.shiftRanges(uri, [change(range(30, 0, 30, 0), 'x\ny\n')]);
    manager.shiftRanges(fakeUri('file:///other.ts'), [change(range(0, 0, 0, 0), 'x\ny\n')]);

    assert.deepStrictEqual(positions(manager.getAlerts(uri)[0]), [9, 0, 14, 1]);
  });

  it('applies several changes of one event, each given in the coordinates before the event', () => {
    const { manager, uri } = setup();

    manager.shiftRanges(uri, [change(range(1, 0, 1, 0), 'x\n'), change(range(3, 0, 5, 0), '')]);

    assert.deepStrictEqual(positions(manager.getAlerts(uri)[0]), [8, 0, 13, 1]);
  });
});

describe('DiagnosticsManager: an alert whose code is deleted is removed (review #85 round 2, Malyus20)', () => {
  it('removes an alert left with an empty range, from the alerts and from Problems', () => {
    const port = new FakeDiagnosticPort();
    const manager = new DiagnosticsManager(port, fakeBuilder);
    const input = alert('high', { range: { start: { line: 9, character: 0 }, end: { line: 14, character: 1 } } as any });
    const kept = alert('high', { range: linesRange(30, 32), sourceRepo: 'other/source' });
    manager.report(input);
    manager.report(kept);

    manager.shiftRanges(input.uri, [{ range: { start: { line: 9, character: 0 }, end: { line: 14, character: 1 } } as any, text: '' }]);

    assert.deepStrictEqual(manager.getAlerts(input.uri).map((a) => a.sourceRepo), ['other/source']);
    assert.strictEqual(diagnosticsFor(port, input.uri).length, 1);
  });
});
