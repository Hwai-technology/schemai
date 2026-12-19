import 'mocha';
import * as assert from 'assert';
import { CodeCache } from '../../llm/codeCache';

describe('CodeCache (P11)', () => {
  it('keeps the code of the latest alerts in memory and forgets the oldest', () => {
    const cache = new CodeCache(2);
    cache.remember('a', '1');
    cache.remember('b', '2');
    cache.remember('c', '3');
    assert.deepStrictEqual([cache.get('a'), cache.get('b'), cache.get('c')], ['', '2', '3']);
  });
});
