import 'mocha';
import * as assert from 'assert';
import { formatExplanation, parseExplanation } from '../../llm/explanationParser';

const valid = {
  compatibility: 'incompatible',
  summary: 'GPL-3.0 code cannot be reused under MIT.',
  obligations: ['Publish the source code'],
  actions: ['Rewrite the fragment']
};

describe('Explanation parser (P11)', () => {
  it('accepts a valid answer, also inside a Markdown fence', () => {
    assert.deepStrictEqual(parseExplanation(JSON.stringify(valid)), valid);
    assert.deepStrictEqual(parseExplanation('```json\n' + JSON.stringify(valid) + '\n```'), valid);
  });

  it('rejects anything that does not have the agreed structure', () => {
    const bad = [
      '', '   ', 'GPL is fine, go ahead!', 'null', '[]', '{"compatibility":"incompat',
      JSON.stringify({ ...valid, compatibility: 'yes' }),
      JSON.stringify({ ...valid, summary: ' ' }),
      JSON.stringify({ ...valid, obligations: 'none' }),
      JSON.stringify({ ...valid, actions: [1, 2] })
    ];
    for (const text of bad) {
      assert.strictEqual(parseExplanation(text), undefined, text);
    }
  });

  it('formats the answer in the language of the user', () => {
    const es = formatExplanation(valid as never, 'es');
    assert.ok(es.includes('Obligaciones') && es.includes('- Publish the source code'));
    assert.ok(formatExplanation(valid as never, 'en').includes('Obligations'));
  });

  it('leaves out empty lists', () => {
    assert.ok(!formatExplanation({ ...valid, obligations: [] } as never, 'en').includes('Obligations'));
  });
});
