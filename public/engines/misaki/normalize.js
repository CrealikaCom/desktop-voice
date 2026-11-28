// Additions to misaki (our own, not from misaki): what misaki passes to the network whole and gets nonsense back:
// times and ratios with a colon, web and mail addresses, simple fractions, St./Mt./Ft., dashes without spaces.
// They are written out as words before tokenizing.
// Found by a Kokoro -> Whisper check.

const TLD = 'com|org|net|edu|gov|io|ai|app|dev|info|biz|me|tv|co|us|uk|ru|de|fr|eu|ca|au|jp|cn|in';
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const URL_RE = new RegExp(String.raw`\b(?:https?:\/\/)?(?:www\.)?[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:${TLD})\b(?:\/[^\s"'<>()]*[^\s"'<>().,;:!?])?|\bhttps?:\/\/[^\s"'<>()]*[^\s"'<>().,;:!?]`, 'giu');
const SPOKEN = { '.': ' dot ', '/': ' slash ', '@': ' at ', _: ' underscore ', '-': ' dash ', ':': ' colon ', '?': ' question mark ', '=': ' equals ', '&': ' and ', '#': ' hash ', '%': ' percent ', '+': ' plus ' };

// misaki reads "www" as one word ("ˈɔɔ"), so it is spelled letter by letter
const speak = (s) => s.replace(/^www\./i, 'w w w.').replace(/[./@_\-:?=&#%+]/g, (c) => SPOKEN[c]).replace(/\s+/g, ' ').trim();

function time(h, m) {
  const hour = String(Number(h));
  if (m === '00') return `${hour} o'clock`;
  return m[0] === '0' ? `${hour} oh ${m[1]}` : `${hour} ${m}`;
}

const DENOMINATORS = { 2: ['half', 'halves'], 3: ['third', 'thirds'], 4: ['quarter', 'quarters'], 5: ['fifth', 'fifths'],
  6: ['sixth', 'sixths'], 8: ['eighth', 'eighths'], 10: ['tenth', 'tenths'], 16: ['sixteenth', 'sixteenths'] };

function fraction(m, a, b) {
  const d = DENOMINATORS[Number(b)];
  if (!d || Number(a) === 0 || Number(a) >= 100) return m;
  return `${a} ${Number(a) === 1 ? d[0] : d[1]}`;
}

export function normalize(text) {
  return text
    .replace(/\bSt\.(?= \p{Lu})/gu, 'Saint')
    .replace(/(?<=\p{Lu}\p{Ll}+ )St(\.?)(?=[\s,;:!?)]|$)/gu, 'Street$1')
    .replace(/\bMt\.(?= \p{Lu})/gu, 'Mount')
    .replace(/\bFt\.(?= \p{Lu})/gu, 'Fort')
    .replace(/(?<![\d/.])\b(\d+)\/(\d+)\b(?!\/\d)/g, fraction)
    .replace(EMAIL, (m) => ` ${speak(m)} `)
    .replace(URL_RE, (m) => ` ${speak(m.replace(/^https?:\/\//i, '').replace(/\/$/, ''))} `)
    .replace(/(?<![\d:])\b([01]?\d|2[0-3]):([0-5]\d)\b(?!:\d)/g, (_, h, m) => time(h, m))
    .replace(/(?<![\d:.])\b(\d+):(\d+)\b(?![:.]\d)/g, '$1 to $2')
    // dashes without spaces ("Bob?—or", "rights—that’s"): misaki glues them to the words and sends the whole thing to BART
    .replace(/\s*([—–])\s*/g, ' $1 ')
    .replace(/ {2,}/g, ' ')
    .replace(/ ([,.;!?])/g, '$1');
}
