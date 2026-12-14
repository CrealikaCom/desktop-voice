// The button that puts a stress mark on the vowel at the caret of a text field.
import { showToast } from '/crealika-ui-core/crealika-ui.js';
import { replaceRange } from '/tags-input.js';
import { toggleStress } from '/text/stress.js';

export function createStressButton(field) {
  const button = Object.assign(document.createElement('button'), {
    type: 'button', className: 'cr-button', textContent: 'Stress mark',
    title: 'Put the cursor after a vowel of a Russian word and click: the stress goes there. Click again to take it off. A word has one mark.',
  });
  // The field keeps its caret.
  button.addEventListener('mousedown', (e) => e.preventDefault());
  button.addEventListener('click', () => {
    const change = toggleStress(field.value, field.selectionStart);
    if (!change) {
      field.focus();
      showToast('Put the cursor after a vowel in a Russian word first.');
      return;
    }
    replaceRange(field, change.from, change.to, change.value);
    field.setSelectionRange(change.caret, change.caret);
  });
  return button;
}
