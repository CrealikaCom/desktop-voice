// Control tags in a text field: a palette to click, and suggestions while a tag is being typed ("<|").
import { suggestTags, TAG_GROUPS } from '/text/tags.js';

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

// Replaces [from, to) and keeps the field's undo history (setRangeText drops it).
export function replaceRange(field, from, to, value) {
  field.focus();
  field.setSelectionRange(from, to);
  if (document.execCommand('insertText', false, value)) return;
  field.setRangeText(value, from, to, 'end');
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

// Puts a tag at [from, to). The written sound after it stays selected, so typing replaces it.
function insertTag(field, { tag, sound }, from = field.selectionStart, to = field.selectionEnd) {
  replaceRange(field, from, to, tag + sound);
  const end = from + tag.length + sound.length;
  field.setSelectionRange(end - sound.length, end);
}

/** The palette under a text field: groups of tags, a click inserts one at the caret. */
export function createTagPalette(field) {
  return el('div', { className: 'voice-tag-groups' }, ...TAG_GROUPS.map((g) => el('div', { className: 'voice-tag-group', role: 'group', ariaLabel: g.name },
    el('span', { className: 'voice-tag-name', textContent: g.name }),
    el('div', { className: 'voice-tag-list' }, ...g.tags.map((t) => {
      const b = el('button', { type: 'button', className: 'voice-tag', textContent: t.label, title: `${t.tag}${t.sound} – ${t.hint}` });
      // The field keeps its caret.
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => insertTag(field, t));
      return b;
    })))));
}

const MIRRORED = ['boxSizing', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'paddingTop', 'paddingRight', 'paddingBottom',
  'paddingLeft', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'tabSize'];

// Where the character at index is, relative to the field: the same text laid out in a hidden block.
function caretPosition(field, index) {
  const style = getComputedStyle(field);
  const mirror = el('div', { className: 'voice-tag-mirror' });
  for (const p of MIRRORED) mirror.style[p] = style[p];
  mirror.style.borderStyle = 'solid';
  mirror.style.width = `${field.clientWidth + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth)}px`;
  const mark = el('span', { textContent: '​' });
  mirror.append(field.value.slice(0, index), mark);
  field.parentNode.append(mirror);
  const at = { left: mark.offsetLeft, top: mark.offsetTop - field.scrollTop, height: mark.offsetHeight };
  mirror.remove();
  return at;
}

let lists = 0;

/** Suggestions under the caret while "<|..." is being typed; enabled() turns them on for the model. */
export function attachTagSuggestions(field, { enabled }) {
  const box = el('div', { className: 'voice-tag-field' });
  field.replaceWith(box);
  const list = el('ul', { className: 'voice-tag-menu', role: 'listbox', id: `tag-menu-${++lists}`, ariaLabel: 'Control tags', hidden: true });
  box.append(field, list);
  field.setAttribute('aria-autocomplete', 'list');
  field.setAttribute('aria-controls', list.id);
  let found = null;
  let active = 0;

  function close() {
    found = null;
    list.hidden = true;
    field.removeAttribute('aria-activedescendant');
  }
  function choose(i) {
    const { from, items } = found;
    const to = field.selectionStart;
    close();
    insertTag(field, items[i], from, to);
  }
  function highlight(i) {
    active = (i + found.items.length) % found.items.length;
    [...list.children].forEach((li, n) => li.setAttribute('aria-selected', String(n === active)));
    list.children[active].scrollIntoView({ block: 'nearest' });
    field.setAttribute('aria-activedescendant', list.children[active].id);
  }
  function update() {
    const caret = field.selectionStart;
    found = enabled() && caret === field.selectionEnd ? suggestTags(field.value.slice(Math.max(0, caret - 40), caret)) : null;
    if (!found) return close();
    found.from += Math.max(0, caret - 40);
    list.replaceChildren(...found.items.map((t, i) => {
      const li = el('li', { role: 'option', id: `${list.id}-${i}` }, el('span', { textContent: t.tag + t.sound }), el('span', { className: 'muted', textContent: t.hint }));
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        choose(i);
      });
      return li;
    }));
    list.hidden = false;
    const at = caretPosition(field, found.from);
    list.style.left = `${Math.max(0, Math.min(at.left, box.clientWidth - list.offsetWidth))}px`;
    list.style.top = `${at.top + at.height + 2}px`;
    highlight(0);
  }

  field.addEventListener('input', update);
  field.addEventListener('blur', close);
  field.addEventListener('click', update);
  field.addEventListener('scroll', close);
  field.addEventListener('keydown', (e) => {
    if (!found || e.isComposing) return;
    const act = {
      ArrowDown: () => highlight(active + 1),
      ArrowUp: () => highlight(active - 1),
      Enter: () => choose(active),
      Tab: () => choose(active),
      Escape: close,
    }[e.key];
    if (!act) return;
    e.preventDefault();
    act();
  });
  field.addEventListener('keyup', (e) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) update();
  });
}
