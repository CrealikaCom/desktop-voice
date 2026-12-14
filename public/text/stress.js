// Stress marks in Russian text: U+0301 after the stressed vowel, or "+" before it (the notation of Silero).
// A word has one mark at most. Shared by the page and the backend.

const MARK = '\u0301';
// a e yo i o u y e yu ya, small and capital (escaped to keep the source ASCII).
const YO = '\u0451\u0401';
const VOWELS = `\u0430\u0435\u0438\u043e\u0443\u044b\u044d\u044e\u044f\u0410\u0415\u0418\u041e\u0423\u042b\u042d\u042e\u042f${YO}`;
const PLUS = new RegExp(`(?<![\\p{N}+])\\+([${VOWELS}])(?!${MARK})`, 'gu');
const MARKED = new RegExp(`([${VOWELS}])${MARK}`, 'gu');
const WORD = new RegExp(`[\\p{L}${MARK}]+`, 'gu');

/** One notation (U+0301) and one mark in a word, the first one. The letter yo is always stressed and needs none. */
export function normalizeStress(text) {
  return text.replace(PLUS, `$1${MARK}`).replace(WORD, (word) => {
    let seen = false;
    return word.replace(MARKED, (pair, vowel) => {
      if (seen || YO.includes(vowel)) return vowel;
      seen = true;
      return pair;
    });
  });
}

/** Without the marks; accents of other languages stay. */
export const stripStress = (text) => text.replace(MARKED, '$1');

export const hasStress = (text) => normalizeStress(text).search(MARKED) >= 0;

/**
 * The stress button: puts the mark on the vowel at the caret (the one before it, else the nearest in the
 * word), moves it there from another vowel, or takes it off. Returns what to replace, { from, to, value,
 * caret }, or null when there is no word with a vowel at the caret.
 */
export function toggleStress(text, caret) {
  const word = [...text.matchAll(new RegExp(`[\\p{L}${MARK}+]+`, 'gu'))].find((m) => m.index <= caret && caret <= m.index + m[0].length);
  if (!word) return null;
  // The letters of the word without its marks, and the caret among them.
  let bare = '';
  let at = 0;
  let marked = -1;
  [...word[0]].forEach((ch, i) => {
    if (i === caret - word.index) at = bare.length;
    if (ch === MARK) marked = bare.length - 1;
    else if (ch === '+') marked = bare.length;
    else bare += ch;
  });
  if (caret - word.index >= word[0].length) at = bare.length;
  let target = -1;
  for (let i = 0; i < bare.length; i++) {
    if (!VOWELS.includes(bare[i])) continue;
    // Distance from the caret; the vowel right before it comes first, then the one right after.
    const far = (x) => (x < at ? at - 1 - x : x - at + 0.5);
    if (target < 0 || far(i) < far(target)) target = i;
  }
  if (target < 0) return null;
  const value = target === marked ? bare : bare.slice(0, target + 1) + MARK + bare.slice(target + 1);
  return { from: word.index, to: word.index + word[0].length, value, caret: word.index + target + (target === marked ? 1 : 2) };
}
