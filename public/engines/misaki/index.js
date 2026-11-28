// English G2P: a port of misaki: tokens as in spaCy (tokenizer.js), tags (tagger.js), misaki lexicons and rules
// (lexicon.js, g2p.js), BART for words outside the lexicon (bart.js); before tokens, normalize.js: times, ratios,
// addresses. The data files are loaded per accent: us (voices a*) or gb (b*).
import { createBart } from './bart.js';
import { createG2P, Lexicon } from './g2p.js';
import { createTagger } from './tagger.js';
import { normalize } from './normalize.js';
import { createTokenizer } from './tokenizer.js';

/**
 * @param {(name: string) => Promise<any>} json a data file as JSON
 * @param {(name: string) => Promise<ArrayBuffer>} binary a data file as bytes
 * @returns {(accent: 'us'|'gb') => Promise<(text: string) => string>} text -> Kokoro phonemes (as kokoro en_tokenize)
 */
export function createEnglishG2P({ json, binary }) {
  let shared = null;
  const accents = new Map();

  const loadShared = () => (shared ??= Promise.all([json('spacy-tokenizer.json'), json('tagger.json')])
    .then(([rules, model]) => ({ tokenize: createTokenizer(rules), tag: createTagger(model) })));

  function load(accent) {
    if (!accents.has(accent)) {
      accents.set(accent, Promise.all([
        loadShared(), json(`${accent}_gold.json`), json(`${accent}_silver.json`), json(`bart-${accent}.json`), binary(`bart-${accent}.bin`),
      ]).then(([{ tokenize, tag }, gold, silver, manifest, weights]) => {
        const g2p = createG2P({
          lexicon: new Lexicon({ gold, silver, british: accent === 'gb' }),
          fallback: createBart(manifest, new Float32Array(weights)),
        });
        return (text) => {
          const tokens = tokenize(normalize(text));
          const tags = tag(tokens.map((t) => t.text));
          return g2p(tokens.map((t, i) => ({ ...t, tag: tags[i] }))).phonemes;
        };
      }));
      accents.get(accent).catch(() => accents.delete(accent));
    }
    return accents.get(accent);
  }
  return load;
}
