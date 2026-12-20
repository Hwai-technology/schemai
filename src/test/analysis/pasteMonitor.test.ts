import 'mocha';
import * as assert from 'assert';
import { PasteMonitor } from '../../analysis/pasteMonitor';

describe('PasteMonitor (HU-05 T1)', () => {
  it('detects a paste when a change event inserts several lines equal to the clipboard text', async () => {
    const clipboardText = 'function add(a: number, b: number) {\n  return a + b;\n}\n';
    const detectedPastes: { text: string; languageId: string }[] = [];

    const monitor = new PasteMonitor(
      { readText: async () => clipboardText },
      (paste) => {
        detectedPastes.push(paste);
      }
    );

    await monitor.handleTextDocumentChange({
      document: {
        languageId: 'typescript',
        uri: { toString: () => 'file:///test.ts' }
      } as any,
      contentChanges: [
        {
          text: clipboardText,
          range: {} as any,
          rangeOffset: 0,
          rangeLength: 0
        }
      ],
      reason: undefined
    });

    assert.strictEqual(detectedPastes.length, 1);
    assert.strictEqual(detectedPastes[0].text, clipboardText);
    assert.strictEqual(detectedPastes[0].languageId, 'typescript');
  });

  it('ignores normal typing of a single character', async () => {
    const detectedPastes: unknown[] = [];

    const monitor = new PasteMonitor(
      { readText: async () => 'a' },
      (paste) => {
        detectedPastes.push(paste);
      }
    );

    await monitor.handleTextDocumentChange({
      document: {
        languageId: 'typescript',
        uri: { toString: () => 'file:///test.ts' }
      } as any,
      contentChanges: [
        {
          text: 'a',
          range: {} as any,
          rangeOffset: 0,
          rangeLength: 0
        }
      ],
      reason: undefined
    });

    assert.strictEqual(detectedPastes.length, 0);
  });

  it('ignores change events when the clipboard is empty', async () => {
    const detectedPastes: unknown[] = [];

    const monitor = new PasteMonitor(
      { readText: async () => '' },
      (paste) => {
        detectedPastes.push(paste);
      }
    );

    await monitor.handleTextDocumentChange({
      document: {
        languageId: 'typescript',
        uri: { toString: () => 'file:///test.ts' }
      } as any,
      contentChanges: [
        {
          text: 'const x = 1;\nconst y = 2;\n',
          range: {} as any,
          rangeOffset: 0,
          rangeLength: 0
        }
      ],
      reason: undefined
    });

    assert.strictEqual(detectedPastes.length, 0);
  });

  it('detects paste even when VS Code modifies indentation', async () => {
    const clipboardText = 'function doWork() {\n  return 42;\n}';
    const indentedText = '    function doWork() {\n      return 42;\n    }';
    const detectedPastes: { text: string }[] = [];

    const monitor = new PasteMonitor(
      { readText: async () => clipboardText },
      (paste) => {
        detectedPastes.push(paste);
      }
    );

    await monitor.handleTextDocumentChange({
      document: {
        languageId: 'typescript',
        uri: { toString: () => 'file:///test.ts' }
      } as any,
      contentChanges: [
        {
          text: indentedText,
          range: {} as any,
          rangeOffset: 0,
          rangeLength: 0
        }
      ],
      reason: undefined
    });

    assert.strictEqual(detectedPastes.length, 1);
    assert.strictEqual(detectedPastes[0].text, indentedText);
  });
});


describe('PasteMonitor: the alert range is the whole pasted range (acceptance bug 2)', () => {
  /** Fake vscode.Range factory: records plain positions. */
  const createRange = (startLine: number, startCharacter: number, endLine: number, endCharacter: number) =>
    ({ start: { line: startLine, character: startCharacter }, end: { line: endLine, character: endCharacter } }) as any;
  const emptyRangeAt = (line: number, character: number) =>
    ({ start: { line, character }, end: { line, character }, isEmpty: true }) as any;
  const document = { languageId: 'c', uri: { toString: () => 'file:///src/test2.c' } } as any;
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `int pastedLine${i} = computeValue(${i});`);

  const detect = async (text: string, range: unknown) => {
    const detected: { range: any }[] = [];
    const monitor = new PasteMonitor({ readText: async () => text }, (paste) => detected.push(paste), undefined, createRange);
    await monitor.handleTextDocumentChange({
      document,
      contentChanges: [{ text, range: range as any, rangeOffset: 0, rangeLength: 0 }],
      reason: undefined
    });
    assert.strictEqual(detected.length, 1);
    return detected[0].range;
  };

  it('a paste of lines 10-48 (inserted at line 10, ending in a newline) covers lines 10 to 48 to their end', async () => {
    const pasted = lines(39);
    const range = await detect(`${pasted.join('\n')}\n`, emptyRangeAt(9, 0));

    assert.deepStrictEqual(range.start, { line: 9, character: 0 });
    assert.deepStrictEqual(range.end, { line: 47, character: pasted[38].length });
  });

  it('covers the pasted lines also without a final newline, and with Windows line endings', async () => {
    const pasted = lines(3);
    const range = await detect(pasted.join('\r\n'), emptyRangeAt(0, 0));

    assert.deepStrictEqual(range.start, { line: 0, character: 0 });
    assert.deepStrictEqual(range.end, { line: 2, character: pasted[2].length });
  });

  it('starts at the beginning of the first pasted line, even when pasted after other code on that line', async () => {
    const pasted = lines(2);
    const range = await detect(pasted.join('\n'), emptyRangeAt(4, 8));

    assert.deepStrictEqual(range.start, { line: 4, character: 0 });
    assert.deepStrictEqual(range.end, { line: 5, character: pasted[1].length });
  });
});

describe('PasteMonitor: one paste is reported once, however many change events it fires (acceptance bug 4)', () => {
  const createRange = (startLine: number, startCharacter: number, endLine: number, endCharacter: number) =>
    ({ start: { line: startLine, character: startCharacter }, end: { line: endLine, character: endCharacter } }) as any;
  const document = { languageId: 'c', uri: { toString: () => 'file:///src/test2.c' } } as any;
  const pasted = Array.from({ length: 39 }, (_, i) => `int pastedLine${i} = computeValue(${i});`);
  const text = pasted.join('\n');
  const change = (inserted: string, range: unknown) => ({
    document,
    contentChanges: [{ text: inserted, range: range as any, rangeOffset: 0, rangeLength: 0 }],
    reason: undefined
  });

  const setup = () => {
    const clock = { now: 1_000 };
    const detected: { text: string; range: any }[] = [];
    const monitor = new PasteMonitor(
      { readText: async () => text },
      (paste) => detected.push(paste),
      undefined,
      createRange,
      () => clock.now
    );
    return { clock, detected, monitor };
  };

  it('ignores an editor re-indenting the pasted lines right after the paste', async () => {
    const { detected, monitor } = setup();

    await monitor.handleTextDocumentChange(change(text, createRange(0, 0, 0, 0)));
    // e.g. format on paste: the pasted lines are replaced by the same code, re-indented.
    const reindented = pasted.map((line) => `  ${line}`).join('\n');
    await monitor.handleTextDocumentChange(change(reindented, createRange(0, 0, 38, pasted[38].length)));

    assert.strictEqual(detected.length, 1);
    assert.deepStrictEqual(detected[0].range, createRange(0, 0, 38, pasted[38].length));
  });

  it('a re-indent after another edit is not a follow-up any more', async () => {
    const { detected, monitor } = setup();

    await monitor.handleTextDocumentChange(change(text, createRange(0, 0, 0, 0)));
    await monitor.handleTextDocumentChange(change('x', createRange(40, 0, 40, 0)));
    await monitor.handleTextDocumentChange(change(pasted.map((line) => `  ${line}`).join('\n'), createRange(0, 0, 38, pasted[38].length)));

    assert.strictEqual(detected.length, 2);
  });

  it('still reports the same code pasted somewhere else, or pasted again later', async () => {
    const { clock, detected, monitor } = setup();

    await monitor.handleTextDocumentChange(change(text, createRange(0, 0, 0, 0)));
    await monitor.handleTextDocumentChange(change(text, createRange(60, 0, 60, 0)));
    clock.now += 5_000;
    await monitor.handleTextDocumentChange(change(text, createRange(0, 0, 38, pasted[38].length)));

    assert.strictEqual(detected.length, 3);
  });
});
