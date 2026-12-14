// The exact words of a transcript: a recognizer hears a part of a recording whose whole text is known, and
// its mistakes are replaced with that text.

const isLetter = (ch) => /[\p{L}\p{N}]/u.test(ch);
// Letters and digits only, in one case and with one form of yo; at: where each was in the text.
function plain(text) {
  const chars = [];
  const at = [];
  for (let i = 0; i < text.length; i++) {
    if (!isLetter(text[i])) continue;
    const ch = text[i].toLowerCase();
    chars.push(ch === '\u0451' ? '\u0435' : ch);
    at.push(i);
  }
  return { chars, at };
}

/**
 * The part of `text` closest to what was `heard` (edit distance, whole words), or null when nothing in the
 * text is close enough: more than `limit` of the letters differ.
 */
export function exactWords(text, heard, limit = 0.3) {
  const a = plain(heard).chars;
  const { chars: b, at } = plain(text);
  if (!a.length || !b.length) return null;
  // The text may begin and end anywhere: row[j] is the distance of a[0..i] to a part that ends at j,
  // from[j] where this part begins.
  let row = new Uint32Array(b.length + 1);
  let from = Uint32Array.from(row, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = new Uint32Array(b.length + 1);
    const start = new Uint32Array(b.length + 1);
    next[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const swap = row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      const skip = row[j] + 1;
      const add = next[j - 1] + 1;
      const best = Math.min(swap, skip, add);
      next[j] = best;
      start[j] = best === swap ? from[j - 1] : best === skip ? from[j] : start[j - 1];
    }
    row = next;
    from = start;
  }
  let end = 1;
  for (let j = 2; j <= b.length; j++) if (row[j] < row[end]) end = j;
  if (row[end] > a.length * limit || from[end] >= end) return null;
  let first = at[from[end]];
  let last = at[end - 1] + 1;
  // To whole words when most of the word was heard, with the marks after the last one.
  const back = text.slice(0, first).match(/[\p{L}\p{N}]+$/u)?.[0].length ?? 0;
  const ahead = text.slice(last).match(/^[\p{L}\p{N}]+/u)?.[0].length ?? 0;
  const wordAt = (i) => text.slice(i).match(/^[\p{L}\p{N}]+/u)[0].length;
  first = back <= wordAt(first) ? first - back : first + wordAt(first);
  const tail = text.slice(0, last).match(/[\p{L}\p{N}]+$/u)[0].length;
  last = ahead <= tail ? last + ahead : last - tail;
  last += text.slice(last).match(/^[^\s\p{L}\p{N}]*/u)[0].length;
  return text.slice(first, last).trim() || null;
}
