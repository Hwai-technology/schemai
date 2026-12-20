import 'mocha';
import * as assert from 'assert';
import type * as vscode from 'vscode';
import type { RiskSeverity } from '../../types';
import { AlertInput, DiagnosticPort, DiagnosticsManager } from '../../alerts/diagnosticsManager';
import { HistoryManager } from '../../history/historyManager';
import { HistoryStorage, HISTORY_STORAGE_KEY } from '../../history/historyStorage';

/** Fake `context.workspaceState` (vscode.Memento). Values are stored as JSON, like VS Code does. */
class FakeMemento {
  public readonly data = new Map<string, string>();

  get<T>(key: string): T | undefined {
    const raw = this.data.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }

  async update(key: string, value: unknown): Promise<void> {
    this.data.set(key, JSON.stringify(value));
  }
}

/** Fake diagnostic collection behind the real DiagnosticsManager (alerts API, HU-11 T1). */
class FakeDiagnosticPort implements DiagnosticPort {
  public readonly entries = new Map<string, readonly vscode.Diagnostic[]>();
  get(uri: vscode.Uri) {
    return this.entries.get(uri.toString());
  }
  set(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[]) {
    this.entries.set(uri.toString(), diagnostics);
  }
  delete(uri: vscode.Uri) {
    this.entries.delete(uri.toString());
  }
  clear() {
    this.entries.clear();
  }
  dispose() {
    this.entries.clear();
  }
}

const fakeUri = (path: string): vscode.Uri => ({ toString: () => path } as any);
const fakeRange = (line: number): vscode.Range =>
  ({ start: { line, character: 0 }, end: { line, character: 10 } } as any);

const alert = (severity: RiskSeverity, line: number, reason: string): AlertInput => ({
  uri: fakeUri('file:///copied.ts'),
  range: fakeRange(line),
  severity,
  license: 'GPL-3.0',
  sourceRepo: 'example/repo',
  reason
});

function setup(memento = new FakeMemento()) {
  const port = new FakeDiagnosticPort();
  const alerts = new DiagnosticsManager(port, (range, message, severity) => ({ range, message, severity } as any));
  const history = new HistoryManager(new HistoryStorage(memento), alerts);
  /** Messages of the diagnostics currently shown for the test document. */
  const shown = () => (port.entries.get('file:///copied.ts') ?? []).map((d) => d.message);
  return { memento, port, alerts, history, shown };
}

/** Records an alert the way the analysis will: report it and keep it in the history. */
async function reportAndRecord(ctx: ReturnType<typeof setup>, input: AlertInput) {
  ctx.alerts.report(input);
  return ctx.history.record(input);
}

describe('HistoryManager (HU-13 T1)', () => {
  it('records a new alert as pending in workspaceState', async () => {
    const ctx = setup();

    const record = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));

    const stored = ctx.memento.get<{ id: string; reviewStatus: string }[]>(HISTORY_STORAGE_KEY);
    assert.strictEqual(stored?.length, 1);
    assert.strictEqual(stored[0].id, record.id);
    assert.strictEqual(stored[0].reviewStatus, 'PENDING');
  });

  describe('false positive', () => {
    it('marking an alert as false positive stores it in workspaceState', async () => {
      const ctx = setup();
      const record = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));

      const ok = await ctx.history.markFalsePositive(record.id);

      assert.strictEqual(ok, true);
      const stored = ctx.memento.get<{ id: string; reviewStatus: string }[]>(HISTORY_STORAGE_KEY);
      assert.strictEqual(stored?.find((r) => r.id === record.id)?.reviewStatus, 'FALSE_POSITIVE');
    });

    it('removes its diagnostic through the alerts API', async () => {
      const ctx = setup();
      const record = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));
      assert.strictEqual(ctx.shown().length, 1);

      await ctx.history.markFalsePositive(record.id);

      assert.deepStrictEqual(ctx.shown(), []);
    });

    it('keeps the other alerts of the same document visible', async () => {
      const ctx = setup();
      const falsePositive = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));
      await reportAndRecord(ctx, alert('medium', 5, 'copied MPL code'));

      await ctx.history.markFalsePositive(falsePositive.id);

      assert.strictEqual(ctx.shown().length, 1);
      assert.match(ctx.shown()[0], /copied MPL code/);
    });
  });

  describe('reviewed', () => {
    it('the "reviewed" flag is persisted in workspaceState', async () => {
      const ctx = setup();
      const record = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));

      const ok = await ctx.history.markReviewed(record.id);

      assert.strictEqual(ok, true);
      const stored = ctx.memento.get<{ id: string; reviewStatus: string }[]>(HISTORY_STORAGE_KEY);
      assert.strictEqual(stored?.find((r) => r.id === record.id)?.reviewStatus, 'REVIEWED');
    });

    it('the flag survives a restart (a new HistoryManager over the same workspaceState)', async () => {
      const first = setup();
      const record = await reportAndRecord(first, alert('high', 1, 'copied GPL code'));
      await first.history.markReviewed(record.id);

      const afterRestart = setup(first.memento);

      assert.strictEqual(
        afterRestart.history.getRecords().find((r) => r.id === record.id)?.reviewStatus,
        'REVIEWED'
      );
    });

    it('a reviewed alert keeps its diagnostic (it is a real risk the user has seen)', async () => {
      const ctx = setup();
      const record = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));

      await ctx.history.markReviewed(record.id);

      assert.strictEqual(ctx.shown().length, 1);
    });
  });

  it('marking an unknown id returns false and changes nothing', async () => {
    const ctx = setup();
    await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));
    const before = ctx.memento.data.get(HISTORY_STORAGE_KEY);

    assert.strictEqual(await ctx.history.markFalsePositive('unknown-id'), false);
    assert.strictEqual(await ctx.history.markReviewed('unknown-id'), false);
    assert.strictEqual(ctx.memento.data.get(HISTORY_STORAGE_KEY), before);
    assert.strictEqual(ctx.shown().length, 1);
  });
});

describe('HistoryManager ignored alerts (HU-13 T2)', () => {
  it('lists only the alerts marked as false positive', async () => {
    const ctx = setup();
    const ignored = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));
    const reviewed = await reportAndRecord(ctx, alert('medium', 5, 'copied MPL code'));
    await reportAndRecord(ctx, alert('high', 9, 'copied AGPL code'));
    await ctx.history.markFalsePositive(ignored.id);
    await ctx.history.markReviewed(reviewed.id);

    const list = ctx.history.getIgnored();

    assert.deepStrictEqual(list.map((r) => r.id), [ignored.id]);
    assert.strictEqual(list[0].reason, 'copied GPL code');
  });

  it('the list of ignored alerts survives a restart', async () => {
    const first = setup();
    const ignored = await reportAndRecord(first, alert('high', 1, 'copied GPL code'));
    await first.history.markFalsePositive(ignored.id);

    const afterRestart = setup(first.memento);

    assert.deepStrictEqual(afterRestart.history.getIgnored().map((r) => r.id), [ignored.id]);
  });

  it('restoring an ignored alert makes its diagnostic appear again', async () => {
    const ctx = setup();
    const ignored = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));
    await reportAndRecord(ctx, alert('medium', 5, 'copied MPL code'));
    await ctx.history.markFalsePositive(ignored.id);
    assert.strictEqual(ctx.shown().length, 1);

    const ok = await ctx.history.restore(ignored.id);

    assert.strictEqual(ok, true);
    assert.strictEqual(ctx.shown().length, 2);
    assert.ok(ctx.shown().some((m) => /copied GPL code/.test(m)));
  });

  it('a restored alert is pending again in workspaceState and leaves the ignored list', async () => {
    const ctx = setup();
    const ignored = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));
    await ctx.history.markFalsePositive(ignored.id);

    await ctx.history.restore(ignored.id);

    const stored = ctx.memento.get<{ id: string; reviewStatus: string }[]>(HISTORY_STORAGE_KEY);
    assert.strictEqual(stored?.find((r) => r.id === ignored.id)?.reviewStatus, 'PENDING');
    assert.deepStrictEqual(ctx.history.getIgnored(), []);
  });

  it('a restored alert can be ignored again', async () => {
    const ctx = setup();
    const ignored = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));
    await ctx.history.markFalsePositive(ignored.id);
    await ctx.history.restore(ignored.id);

    await ctx.history.markFalsePositive(ignored.id);

    assert.deepStrictEqual(ctx.shown(), []);
    assert.deepStrictEqual(ctx.history.getIgnored().map((r) => r.id), [ignored.id]);
  });

  it('restoring an alert that is not ignored, or an unknown id, returns false and changes nothing', async () => {
    const ctx = setup();
    const pending = await reportAndRecord(ctx, alert('high', 1, 'copied GPL code'));
    const before = ctx.memento.data.get(HISTORY_STORAGE_KEY);

    assert.strictEqual(await ctx.history.restore(pending.id), false);
    assert.strictEqual(await ctx.history.restore('unknown-id'), false);
    assert.strictEqual(ctx.memento.data.get(HISTORY_STORAGE_KEY), before);
    assert.strictEqual(ctx.shown().length, 1);
  });
});

describe('HistoryManager: alerts replaced by a new analysis (HU-07 pipeline)', () => {
  it('does not bring back an alert whose range was analysed again when another alert is ignored', async () => {
    const ctx = setup();
    await reportAndRecord(ctx, alert('high', 1, 'old GPL alert, replaced by a new analysis'));
    const other = await reportAndRecord(ctx, alert('high', 5, 'other GPL alert'));

    // The range of the first alert is analysed again and nothing risky is found.
    ctx.alerts.clearRange(fakeUri('file:///copied.ts'), fakeRange(1));
    ctx.history.releaseRange(fakeUri('file:///copied.ts'), fakeRange(1));

    await ctx.history.markFalsePositive(other.id);

    assert.deepStrictEqual(ctx.shown(), []);
    assert.strictEqual(ctx.history.getRecords().length, 2, 'the audit history keeps both records');
  });

  it('keeps the alerts of other ranges when a range is released', async () => {
    const ctx = setup();
    await reportAndRecord(ctx, alert('high', 1, 'kept GPL alert'));
    await reportAndRecord(ctx, alert('high', 5, 'replaced GPL alert'));
    const third = await reportAndRecord(ctx, alert('medium', 9, 'ignored alert'));

    ctx.alerts.clearRange(fakeUri('file:///copied.ts'), fakeRange(5));
    ctx.history.releaseRange(fakeUri('file:///copied.ts'), fakeRange(5));
    await ctx.history.markFalsePositive(third.id);

    assert.strictEqual(ctx.shown().length, 1);
    assert.ok(ctx.shown()[0].includes('kept GPL alert'));
  });

  it('does not draw a low alert kept in the history when the document is redrawn', async () => {
    const ctx = setup();
    // Low findings are recorded in the history but never shown in Problems.
    await ctx.history.record(alert('low', 2, 'MIT code, compatible'));
    const risky = await reportAndRecord(ctx, alert('high', 7, 'GPL code'));

    await ctx.history.markFalsePositive(risky.id);

    assert.deepStrictEqual(ctx.shown(), []);
  });
});

describe('HistoryManager.restore keeps low alerts out of Problems (review #83 B4)', () => {
  it('restoring a low alert sets it pending again but never shows it in Problems', async () => {
    const ctx = setup();
    // Low findings are recorded but never reported (as the analysis does).
    const low = await ctx.history.record(alert('low', 2, 'MIT is compatible'));
    await ctx.history.markFalsePositive(low.id);

    const ok = await ctx.history.restore(low.id);

    assert.strictEqual(ok, true);
    assert.deepStrictEqual(ctx.shown(), []);
    assert.strictEqual(ctx.history.getRecords().find((r) => r.id === low.id)?.reviewStatus, 'PENDING');
  });
});

describe('HistoryManager.releaseRange forgets ignored alerts too (review #83 B5)', () => {
  it('restoring an alert whose code was replaced and analysed again does not put it on the new code', async () => {
    const ctx = setup();
    const old = await reportAndRecord(ctx, alert('high', 1, 'old GPL alert on code that was replaced'));
    await ctx.history.markFalsePositive(old.id);

    // The code at line 1 is replaced and analysed again: nothing risky is found there now.
    ctx.alerts.clearRange(fakeUri('file:///copied.ts'), fakeRange(1));
    ctx.history.releaseRange(fakeUri('file:///copied.ts'), fakeRange(1));

    await ctx.history.restore(old.id);

    assert.deepStrictEqual(ctx.shown(), []);
    assert.strictEqual(ctx.history.getRecords().find((r) => r.id === old.id)?.reviewStatus, 'PENDING', 'the history entry is restored');
  });

  it('still restores an ignored alert of another range', async () => {
    const ctx = setup();
    const kept = await reportAndRecord(ctx, alert('high', 5, 'ignored alert elsewhere'));
    await ctx.history.markFalsePositive(kept.id);

    ctx.history.releaseRange(fakeUri('file:///copied.ts'), fakeRange(1));
    await ctx.history.restore(kept.id);

    assert.ok(ctx.shown().some((m) => m.includes('ignored alert elsewhere')), JSON.stringify(ctx.shown()));
  });
});

describe('HistoryManager: a record keeps what its risk card shows (acceptance bug 6)', () => {
  it('stores the similarity, the matched file path and the source link, but never the code', async () => {
    const ctx = setup();
    const input: AlertInput = {
      ...alert('high', 1, 'copied GPL code'),
      similarity: 0.93,
      sourcePath: 'src/checksum.c',
      sourceUrl: 'https://github.com/example/repo/blob/abc/src/checksum.c'
    };

    await reportAndRecord(ctx, input);

    const [stored] = ctx.memento.get<Record<string, unknown>[]>(HISTORY_STORAGE_KEY) ?? [];
    assert.strictEqual(stored.similarity, 0.93);
    assert.strictEqual(stored.sourcePath, 'src/checksum.c');
    assert.strictEqual(stored.sourceLink, 'https://github.com/example/repo/blob/abc/src/checksum.c');
    assert.ok(!JSON.stringify(stored).includes('copied code text'), 'the audit history never stores code');
  });
});

describe('HistoryManager: remembered alerts follow the lines they cover (review #85, Malyus20)', () => {
  it('shifts its alerts, so a paste above an alert does not release it', async () => {
    const ctx = setup();
    const input: AlertInput = { ...alert('high', 9, 'GPL at line 10'), range: { start: { line: 9, character: 0 }, end: { line: 14, character: 1 } } as any };
    const record = await reportAndRecord(ctx, input);

    // Six lines pasted at line 6: the GPL code moves to lines 16-21.
    const pasted = { start: { line: 5, character: 0 }, end: { line: 5, character: 0 } } as any;
    ctx.history.shiftRanges(input.uri, [{ range: pasted, text: 'a\nb\nc\nd\ne\nf\n' }]);
    ctx.history.releaseRange(input.uri, { start: { line: 5, character: 0 }, end: { line: 10, character: 1 } } as any);

    assert.deepStrictEqual(ctx.history.activeRecordIdsAt(input.uri, { start: { line: 15, character: 0 }, end: { line: 20, character: 1 } } as any), [record.id]);
  });

  it('moves an alert up when lines above it are deleted', async () => {
    const ctx = setup();
    const input: AlertInput = { ...alert('high', 9, 'GPL at line 10'), range: { start: { line: 9, character: 0 }, end: { line: 14, character: 1 } } as any };
    const record = await reportAndRecord(ctx, input);

    ctx.history.shiftRanges(input.uri, [{ range: { start: { line: 2, character: 0 }, end: { line: 5, character: 0 } } as any, text: '' }]);

    assert.deepStrictEqual(ctx.history.activeRecordIdsAt(input.uri, { start: { line: 6, character: 0 }, end: { line: 11, character: 1 } } as any), [record.id]);
  });
});

describe('HistoryManager: an alert whose code is deleted is forgotten (review #85 round 2, Malyus20)', () => {
  it('drops an alert left with an empty range, so no redraw or restore brings it back', async () => {
    const ctx = setup();
    const input: AlertInput = { ...alert('high', 9, 'GPL at line 10'), range: { start: { line: 9, character: 0 }, end: { line: 14, character: 1 } } as any };
    await reportAndRecord(ctx, input);

    ctx.history.shiftRanges(input.uri, [{ range: { start: { line: 9, character: 0 }, end: { line: 14, character: 1 } } as any, text: '' }]);

    assert.strictEqual(ctx.history.hasAlertFrom(input.uri, input.sourceRepo), false);
  });
});
