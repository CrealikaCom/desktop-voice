// What the voice collections contain: each format becomes the same list of voices
//   { id, name, gender, age, delivery, description, tags, duration, language, transcript, script, credit, file, search }
// transcript: the exact words of the clip, or null when the clip is long and only a part of it will be used;
// script: then the text of the whole clip, if there is one.
import path from 'node:path';

const title = (s) => s.replace(/(^|[\s(-])(\p{L})/gu, (_, before, ch) => before + ch.toUpperCase());
const stem = (rel) => path.posix.basename(rel, path.posix.extname(rel));

// Russian letters as the file names of the `actors` format spell them, from U+0430 on.
const LATIN = 'a b v g d e zh z i y k l m n o p r s t u f h c ch sh sch \u044a y j e yu ya'.split(' ');
const latin = (s) => s.replace(/[\u0430-\u044f\u0451]/g, (ch) => (ch === '\u0451' ? 'e' : LATIN[ch.codePointAt(0) - 0x430]));
// The same spelling made readable: "oljga" -> "olga", "tatjyana" -> "tatyana", "gurjev" -> "guryev".
const readable = (s) => s.replace(/jy/g, 'y').replace(/j(?=[aeiou])/g, 'y').replace(/[j\u044a]/g, '');

/** A test of a text against a search: every word must be there; Cyrillic also matches the Latin spelling. */
export function matcher(query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).map((w) => [...new Set([w, latin(w), readable(latin(w))])]);
  return (text) => words.every((forms) => forms.some((w) => text.includes(w)));
}

// metadata.jsonl with a row per clip.
async function librivox({ files, read }) {
  if (!files.includes('metadata.jsonl')) return [];
  const there = new Set(files);
  const voices = [];
  for (const line of (await read('metadata.jsonl')).split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (!there.has(r.file_name)) continue;
    const name = r.character ?? (r.speaker ? `${r.source} ${r.speaker}` : 'Unnamed part');
    const tags = r.style ?? [];
    voices.push({
      id: r.id, name, gender: r.gender, age: r.age ?? null, delivery: r.delivery ?? null, description: r.description ?? '', tags, duration: r.duration_s, language: 'en', transcript: r.transcript,
      credit: [r.book, r.reader && `read by ${r.reader}`, r.source, r.license === 'cc0-1.0' ? 'CC0' : r.license?.toUpperCase().replace('CC-BY', 'CC BY').replace('-4.0', ' 4.0')].filter(Boolean).join(' · '),
      file: r.file_name,
      search: [name, r.description, r.book, r.reader, r.source, r.age, ...tags].filter(Boolean).join(' ').toLowerCase(),
    });
  }
  return voices;
}

// RU_<Female|Male>_<last>_<first>[_(city)].mp3: several minutes of separate lines, with their text in a .txt.
async function actors({ files, read }) {
  const there = new Set(files);
  const voices = [];
  for (const file of files) {
    const m = /^RU_(Female|Male)_([^_]+)_(.+)\.mp3$/.exec(file);
    if (!m) continue;
    const id = stem(file);
    const text = there.has(`${id}.txt`) ? (await read(`${id}.txt`)).replace(/\s+/g, ' ').trim() : '';
    const raw = `${m[3].replaceAll('_', ' ')} ${m[2]}`.replace(/^(\S+) (\(.+\)) (\S+)$/, '$1 $3 $2');
    const name = title(readable(raw));
    voices.push({
      id, name, gender: m[1].toLowerCase(), age: null, delivery: null, description: text.length > 160 ? `${text.slice(0, 160).replace(/\s\S*$/, '')}…` : text,
      tags: [], duration: null, language: 'ru', transcript: null, script: text, credit: '', file, search: `${raw} ${name}`.toLowerCase(),
    });
  }
  return voices.sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

export const READERS = { librivox, actors };
