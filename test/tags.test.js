import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cyrillicRatio, splitText } from '../public/text/sentences.js';
import { mapOutsideTags, stripTags, suggestTags, TAG_GROUPS } from '../public/text/tags.js';

test('the palette has the 43 tags of the model', () => {
  const tags = TAG_GROUPS.flatMap((g) => g.tags.map((t) => t.tag));
  assert.equal(new Set(tags).size, 43);
  assert.ok(tags.every((t) => /^<\|(emotion|style|prosody|sfx):[a-z_]+\|>$/.test(t)));
});

test('tags are left out without joining words or breaking paragraphs', () => {
  assert.equal(stripTags('<|emotion:awe|>One <|prosody:pause|> two.<|sfx:sigh|>Uh\n\nthree<|prosody:pause|>four'), 'One two.Uh\n\nthree four');
  assert.equal(stripTags('a  b | c <x>'), 'a  b | c <x>');
});

test('text between the tags is changed, the tags are not', async () => {
  assert.equal(await mapOutsideTags('<|emotion:awe|>One <|prosody:pause|> two', async (s) => s.trim().toUpperCase()), '<|emotion:awe|>ONE <|prosody:pause|> TWO');
});

test('suggestions follow what is typed after "<|"', () => {
  assert.equal(suggestTags('no tag here'), null);
  assert.equal(suggestTags('done <|sfx:cough|>'), null);
  assert.equal(suggestTags('<|zzz'), null);
  assert.equal(suggestTags('Hi <|').items.length, 43);
  const s = suggestTags('Hi <|lau');
  assert.equal(s.from, 3);
  assert.equal(s.items[0].tag, '<|sfx:laughter|>');
  assert.deepEqual(suggestTags('<|prosody:pa').items.map((t) => t.tag), ['<|prosody:pause|>']);
  assert.ok(suggestTags('<|long p').items.some((t) => t.tag === '<|prosody:long_pause|>'));
});

test('sentences: tags are not words, and a long sentence keeps its delivery on every part', () => {
  assert.deepEqual(splitText('One. <|sfx:laughter|>Haha, two. <|prosody:pause|>').map((s) => s.text), ['One.', '<|sfx:laughter|>Haha, two. <|prosody:pause|>']);
  assert.deepEqual(splitText('Wait. <|prosody:pause|> and go.').map((s) => s.text), ['Wait. <|prosody:pause|> and go.']);
  const long = splitText(`<|emotion:fear|><|sfx:sigh|>Uh, ${'some more words, '.repeat(30)}the end.`);
  assert.ok(long.length > 1);
  assert.ok(long[0].text.startsWith('<|emotion:fear|><|sfx:sigh|>Uh'));
  for (const s of long.slice(1)) assert.match(s.text, /^<\|emotion:fear\|>(?!<)/);
  assert.equal(cyrillicRatio('<|emotion:contemplation|>\u0414\u0430.'), 1);
});
