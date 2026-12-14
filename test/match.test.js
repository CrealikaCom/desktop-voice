import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exactWords } from '../public/text/match.js';

const text = 'Hello, Riverport. This is Theresa Sedmak. I am replacing Bobby Redford. Bobby took a day off. I hope you all wish him a quick recovery!';

test('what was heard becomes the words of the known text', () => {
  assert.equal(exactWords(text, 'Hello Reverport! This is Teresa Sedmack. I am replacing Bobi Retford.'), 'Hello, Riverport. This is Theresa Sedmak. I am replacing Bobby Redford.');
  assert.equal(exactWords(text, 'i hope you all wish him a quick recover'), 'I hope you all wish him a quick recovery!');
  assert.equal(exactWords(text, 'bobby took a day of'), 'Bobby took a day off.');
  assert.equal(exactWords(text, 'Something completely different was said here'), null);
  assert.equal(exactWords(text, ''), null);
  assert.equal(exactWords('', 'hello'), null);
  // The letter yo is often written without its dots.
  assert.equal(exactWords('\u0412\u0441\u0451 \u0445\u043e\u0440\u043e\u0448\u043e.', '\u0432\u0441\u0435 \u0445\u043e\u0440\u043e\u0448\u043e'), '\u0412\u0441\u0451 \u0445\u043e\u0440\u043e\u0448\u043e.');
});
