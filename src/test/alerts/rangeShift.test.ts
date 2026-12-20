import 'mocha';
import * as assert from 'assert';
import type * as vscode from 'vscode';
import { RangeFactory, shiftRange, TextChange } from '../../alerts/rangeShift';

const range = (sl: number, sc: number, el: number, ec: number): vscode.Range =>
  ({ start: { line: sl, character: sc }, end: { line: el, character: ec } } as unknown as vscode.Range);
const createRange: RangeFactory = range;
const change = (r: vscode.Range, text: string): TextChange => ({ range: r, text });
const positions = (r: vscode.Range | undefined) =>
  r ? [r.start.line, r.start.character, r.end.line, r.end.character] : undefined;

/** An alert on the code pasted at line 10, without a final newline: lines 10-15, ending after '}'. */
const ALERT = range(9, 0, 14, 1);

describe('shiftRange (review #85 round 2, Malyus20)', () => {
  it('text inserted exactly at the end of a range does not extend it (Enter after the pasted code)', () => {
    assert.strictEqual(shiftRange(ALERT, [change(range(14, 1, 14, 1), '\n')], createRange), undefined);
    assert.strictEqual(shiftRange(ALERT, [change(range(14, 1, 14, 1), 'more();\nother();')], createRange), undefined);
  });

  it('text inserted exactly at the start of a range moves the range (it is before the code)', () => {
    assert.deepStrictEqual(positions(shiftRange(ALERT, [change(range(9, 0, 9, 0), 'a\nb\n')], createRange)), [11, 0, 16, 1]);
  });

  it('a range whose start is inside replaced text starts at the beginning of the new text', () => {
    const shifted = shiftRange(ALERT, [change(range(5, 0, 10, 3), 'abc\ndef')], createRange);

    assert.deepStrictEqual(positions(shifted), [5, 0, 10, 1]);
  });

  it('a range whose code is deleted becomes empty', () => {
    const shifted = shiftRange(ALERT, [change(range(9, 0, 14, 1), '')], createRange);

    assert.ok(shifted);
    assert.deepStrictEqual(positions(shifted), [9, 0, 9, 0]);
  });
});
