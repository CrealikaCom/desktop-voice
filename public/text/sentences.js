// Paragraph -> sentences (Russian and English): a boundary follows .!?… (with closing quotes and brackets)
// when the next word does not start with a lowercase letter, except after abbreviations, initials and an item
// number; pieces without letters or digits join the neighbouring sentence; a sentence longer than the limit
// is split at ; : , or a dash, else at a space. Control tags (tags.js) are not words; the ones at the start of
// a sentence are repeated on every part of it. Shared by the page and the backend.
import { leadingTags, stripTags } from './tags.js';

const CLOSERS = '\u00bb"\u201d\u2019\')]';
const OPENERS_AND_DASHES = '«"“„\'‘([—–-….';
const TERMINATOR = /[.!?…]+[»"”’')\]]*(?=\s)/gu;
// Russian abbreviations (escaped to keep the source ASCII): g, gg, ul, pr, prosp, per, pl, nab, d, kv, korp,
// im, prof, akad, dots, tov, gr, g-n, g-zha, sm, sr, ris, tabl, str, st, sv, gl, pp, tt, vv, napr, ok.
const ABBREVIATIONS = new Set(`\u0433 \u0433\u0433 \u0443\u043b \u043f\u0440 \u043f\u0440\u043e\u0441\u043f \u043f\u0435\u0440 \u043f\u043b \u043d\u0430\u0431 \u0434 \u043a\u0432 \u043a\u043e\u0440\u043f \u0438\u043c \u043f\u0440\u043e\u0444 \u0430\u043a\u0430\u0434 \u0434\u043e\u0446 \u0442\u043e\u0432 \u0433\u0440 \u0433-\u043d \u0433-\u0436\u0430 \u0441\u043c \u0441\u0440 \u0440\u0438\u0441 \u0442\u0430\u0431\u043b \u0441\u0442\u0440 \u0441\u0442 \u0441\u0432 \u0433\u043b \u043f\u043f \u0442\u0442 \u0432\u0432 \u043d\u0430\u043f\u0440 \u043e\u043a
  mr mrs ms dr prof st mt sr rev gen col capt lt sgt gov sen rep vol fig pp
  ch vs cf approx dept`.split(/\s+/));
const NUMBER_ABBREVIATIONS = new Set(['no', 'nos']);
// "t. d.", "t. p.", "i dr", "i pr" (Russian "etc.") and "etc".
const ENUMERATION_END = /(?:(?<![\p{L}\p{N}_])\u0442\.\s?[\u0434\u043f]|(?<![\p{L}\p{N}_])\u0438\s+\u0434\u0440|(?<![\p{L}\p{N}_])\u0438\s+\u043f\u0440|(?<![\p{L}\p{N}_])etc)$/iu;
const TOKEN_BEFORE = /[\p{L}\p{N}_][\p{L}\p{N}_-]*(?:\.[\p{L}\p{N}_][\p{L}\p{N}_-]*)*$/u;
const SOFT_BREAK = /[;:,](?=\s)|\s(?=[—–]\s)/gu;
const hasWord = (s) => /[\p{L}\p{N}]/u.test(stripTags(s));
const isLower = (ch) => ch !== ch.toUpperCase() && ch === ch.toLowerCase();
const isAlpha = (s) => /^\p{L}+$/u.test(s);

function firstSignificant(text) {
  for (const ch of text) {
    if (/\s/u.test(ch) || OPENERS_AND_DASHES.includes(ch)) continue;
    return ch;
  }
  return null;
}

function isBoundary(text, m) {
  const first = firstSignificant(stripTags(text.slice(m.index + m[0].length, m.index + m[0].length + 400)));
  if (first === null || isLower(first)) return false;
  if (m[0].replace(/[»"”’')\]]+$/u, '') !== '.') return true;
  const before = text.slice(0, m.index);
  if (ENUMERATION_END.test(before)) return true;
  const tm = TOKEN_BEFORE.exec(before);
  if (!tm) return true;
  const token = tm[0];
  const parts = token.split('.');
  if (parts.length > 1 && parts.every((p) => isAlpha(p) && p.length <= 3)) return false; // e.g., U.S.
  if ([...token].length === 1 && isAlpha(token)) return false; // initials: A. S. Pushkin
  if (ABBREVIATIONS.has(token.toLowerCase())) return false;
  if (NUMBER_ABBREVIATIONS.has(token.toLowerCase()) && /\p{N}/u.test(first)) return false;
  if (/^\p{N}+$/u.test(token) && before.trim() === token) return false; // "1. Text"
  return true;
}

export function splitSentences(paragraph) {
  const text = paragraph.replace(/\s+/gu, ' ').trim();
  const raw = [];
  let start = 0;
  for (const m of text.matchAll(TERMINATOR)) {
    if (isBoundary(text, m)) {
      raw.push(text.slice(start, m.index + m[0].length).trim());
      start = m.index + m[0].length;
    }
  }
  raw.push(text.slice(start).trim());
  const merged = [];
  for (const s of raw.filter(Boolean)) {
    if (merged.length && !(hasWord(merged.at(-1)) && hasWord(s))) merged[merged.length - 1] += ` ${s}`;
    else merged.push(s);
  }
  return merged;
}

export function splitLong(sentence, limit) {
  const parts = [];
  let s = sentence;
  while (s.length > limit) {
    const window = s.slice(0, limit + 1);
    const minimum = Math.floor(limit / 3);
    let cut = 0;
    for (const m of window.matchAll(SOFT_BREAK)) {
      const at = ';:,'.includes(m[0]) ? m.index + 1 : m.index;
      if (at >= minimum) cut = Math.max(cut, at);
    }
    if (!cut) {
      cut = window.lastIndexOf(' ');
      if (cut < minimum) cut = limit;
    }
    parts.push(s.slice(0, cut).trim());
    s = s.slice(cut).trim();
  }
  parts.push(s);
  return parts.filter(Boolean);
}

// Sentences of a paragraph, none longer than limit characters.
export const sentencesOf = (paragraph, limit = 300) => splitSentences(paragraph).flatMap((s) => {
  const lead = leadingTags(s);
  return splitLong(s, limit).map((part, i) => (i ? lead + part : part));
});

// Paragraphs: blocks between empty lines, their lines joined; blocks without letters or digits are dropped.
export function paragraphsOf(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').split(/\n\s*\n/)
    .map((block) => block.split('\n').map((l) => l.trim()).filter(Boolean).join(' '))
    .filter(hasWord);
}

// Share of Cyrillic letters among all letters (0 when there are none).
export function cyrillicRatio(text) {
  const letters = stripTags(text).match(/\p{L}/gu) ?? [];
  if (!letters.length) return 0;
  return letters.filter((c) => /[\u0400-\u04ff]/.test(c)).length / letters.length;
}

// Text -> [{paragraph, text}] with sentences no longer than limit characters.
export function splitText(text, limit = 300) {
  return paragraphsOf(text).flatMap((p, paragraph) => sentencesOf(p, limit).map((s) => ({ paragraph, text: s })));
}
