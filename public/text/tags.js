// Inline control tags of Higgs Audio v3: <|category:value|>. Shared by the page and the backend.
//
// Two placements (from the model's PROMPTING.md): emotion, style, speed, pitch and expression go to the
// start of a sentence and colour all of it; sounds and pauses go exactly where they should be heard, and
// a sound is followed by how it is written, without a space. Other tags are read aloud literally.

// [value, what it does, how the sound is written]
const GROUPS = [
  ['Emotion', 'emotion', [
    ['elation', 'joy'], ['amusement', 'playful laughter'], ['enthusiasm', 'excitement'], ['determination', 'firmness'],
    ['pride', 'confidence'], ['contentment', 'calm satisfaction'], ['affection', 'warmth'], ['relief', 'relief'],
    ['contemplation', 'thoughtful'], ['confusion', 'confused'], ['surprise', 'surprised'], ['awe', 'wonder'],
    ['longing', 'yearning'], ['arousal', 'heightened desire'], ['anger', 'anger'], ['fear', 'fear'], ['disgust', 'disgust'],
    ['bitterness', 'bitterness'], ['sadness', 'sadness'], ['shame', 'shame'], ['helplessness', 'helplessness'],
  ]],
  ['Style', 'style', [['singing', 'singing'], ['shouting', 'projected voice'], ['whispering', 'whisper']]],
  ['Delivery', 'prosody', [
    ['speed_very_slow', 'about ×0.65'], ['speed_slow', 'about ×0.85'], ['speed_fast', 'about ×1.2'], ['speed_very_fast', 'about ×1.4'],
    ['pitch_low', 'about 3 semitones lower'], ['pitch_high', 'about 2.5 semitones higher'],
    ['expressive_high', 'more expressive'], ['expressive_low', 'flatter'],
  ]],
  ['Pauses', 'prosody', [['pause', '0.4 to 0.7 s'], ['long_pause', '0.7 to 1.5 s']]],
  ['Sounds', 'sfx', [
    ['laughter', 'laughing', 'Haha'], ['sigh', 'a sigh', 'Uh'], ['cough', 'a cough', 'Ahem'], ['crying', 'crying', 'Boohoo'],
    ['screaming', 'a scream', 'Aaah'], ['humming', 'humming', 'Hmm'], ['sniff', 'a sniff', 'Sff'], ['sneeze', 'a sneeze', 'Achoo'],
    ['burping', 'a burp', 'Burp'],
  ]],
];

/** [{ name, inline, tags: [{ tag, label, hint, sound }] }]; inline: placed where it should be heard. */
export const TAG_GROUPS = GROUPS.map(([name, category, values]) => ({
  name,
  inline: name === 'Pauses' || name === 'Sounds',
  tags: values.map(([value, hint, sound = '']) => ({ tag: `<|${category}:${value}|>`, label: value.replaceAll('_', ' '), hint, sound })),
}));
const ALL = TAG_GROUPS.flatMap((g) => g.tags);
const SENTENCE_LEVEL = new Set(TAG_GROUPS.filter((g) => !g.inline).flatMap((g) => g.tags.map((t) => t.tag)));

const TAG = /<\|[a-z]+:[a-z_]+\|>/g;

const BETWEEN_WORDS = /([\p{L}\p{N}])(?:<\|[a-z]+:[a-z_]+\|>)+(?=[\p{L}\p{N}])/gu;

/** The text without tags; words that only a tag separated get a space. */
export const stripTags = (text) => (String(text).includes('<|') ? String(text).replace(BETWEEN_WORDS, '$1 ').replace(TAG, '').replace(/ {2,}/g, ' ') : String(text));

/** Applies an async function to the text between the tags; the tags and the spaces next to them stay. */
export async function mapOutsideTags(text, fn) {
  let out = '';
  let at = 0;
  const plain = async (s) => {
    const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
    return before + (body ? await fn(body) : '') + after;
  };
  for (const m of text.matchAll(TAG)) {
    out += (await plain(text.slice(at, m.index))) + m[0];
    at = m.index + m[0].length;
  }
  return out + (await plain(text.slice(at)));
}

/** The sentence-level tags a sentence starts with: they are repeated on every part of a long sentence. */
export function leadingTags(sentence) {
  const lead = /^(?:<\|[a-z]+:[a-z_]+\|>\s*)+/.exec(sentence)?.[0] ?? '';
  return (lead.match(TAG) ?? []).filter((t) => SENTENCE_LEVEL.has(t)).join('');
}

/**
 * Suggestions for a tag being typed right before the caret: { from, items }, or null when none is.
 * The tag starts at from; what follows "<|" is looked for in the category, the value and the hint.
 */
export function suggestTags(before) {
  const m = /<\|([a-z_: ]{0,30})$/i.exec(before);
  if (!m) return null;
  const query = m[1].toLowerCase().replaceAll(' ', '_');
  const score = ({ tag, hint }) => {
    const body = tag.slice(2, -2);
    if (body.startsWith(query)) return 0;
    if (body.split(':')[1].startsWith(query)) return 1;
    return body.includes(query) || hint.includes(m[1].toLowerCase()) ? 2 : 3;
  };
  const items = ALL.map((t) => [score(t), t]).filter(([s]) => s < 3).sort((a, b) => a[0] - b[0]).map(([, t]) => t);
  return items.length ? { from: m.index, items } : null;
}
