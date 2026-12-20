import type * as vscode from 'vscode';

/** One edit of a document change event (vscode.TextDocumentContentChangeEvent). */
export interface TextChange {
  readonly range: vscode.Range;
  readonly text: string;
}

/** Builds a range (vscode.Range in the extension; a plain object where `vscode` is not loaded). */
export type RangeFactory = (startLine: number, startCharacter: number, endLine: number, endCharacter: number) => vscode.Range;

interface PositionLike {
  readonly line: number;
  readonly character: number;
}

const compare = (a: PositionLike, b: PositionLike): number => a.line - b.line || a.character - b.character;

/**
 * vscode.Range when the `vscode` module is available (inside the extension
 * host), otherwise a plain { start, end } object (unit tests).
 */
export const defaultRangeFactory: RangeFactory = (startLine, startCharacter, endLine, endCharacter) => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Range } = require('vscode') as typeof vscode;
    return new Range(startLine, startCharacter, endLine, endCharacter);
  } catch {
    return {
      start: { line: startLine, character: startCharacter },
      end: { line: endLine, character: endCharacter }
    } as unknown as vscode.Range;
  }
};

/**
 * Where the `edge` of a range is after `change`: positions before it stay,
 * those after it move with the text. Text inserted right at the end of a
 * range is not part of it, and a start inside replaced text moves to the
 * start of the new text (so the new code's analysis replaces the alert).
 */
const shiftPosition = (position: PositionLike, change: TextChange, edge: 'start' | 'end'): PositionLike => {
  const { start, end } = change.range;
  if (compare(position, start) <= 0 && compare(position, end) < 0) {
    return position;
  }
  if (edge === 'end' && compare(position, start) === 0) {
    // Text inserted right after the alert's code is not part of it.
    return position;
  }
  const lines = change.text.split(/\r?\n/);
  const lastInserted = lines[lines.length - 1];
  const insertedEnd: PositionLike = {
    line: start.line + lines.length - 1,
    character: lines.length === 1 ? start.character + lastInserted.length : lastInserted.length
  };
  if (compare(position, end) < 0) {
    // Inside the replaced text: the range covers the new text.
    return edge === 'start' ? start : insertedEnd;
  }
  return position.line === end.line
    ? { line: insertedEnd.line, character: insertedEnd.character + (position.character - end.character) }
    : { line: position.line + (insertedEnd.line - end.line), character: position.character };
};

/** True when an edit deleted all the code of the range. */
export const isDeleted = (range: vscode.Range): boolean => compare(range.start, range.end) >= 0;

/**
 * `range` after the edits of one change event, or `undefined` when it did not
 * move. The changes of one event are all given in the coordinates of the
 * document before the event, so they are applied from the last to the first.
 */
export const shiftRange = (
  range: vscode.Range,
  changes: readonly TextChange[],
  createRange: RangeFactory
): vscode.Range | undefined => {
  if (!range?.start || !range.end) {
    return undefined;
  }
  let start: PositionLike = range.start;
  let end: PositionLike = range.end;
  const lastFirst = [...changes].sort((a, b) => compare(b.range.start, a.range.start));
  for (const change of lastFirst) {
    start = shiftPosition(start, change, 'start');
    end = shiftPosition(end, change, 'end');
  }
  if (compare(start, range.start) === 0 && compare(end, range.end) === 0) {
    return undefined;
  }
  return createRange(start.line, start.character, end.line, end.character);
};
