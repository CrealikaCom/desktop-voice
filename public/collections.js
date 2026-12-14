// Voice collections: the cards on the Models tab (download, pause, remove) and the window that browses
// them: search and filter, listen, and take a clip into the form of the Voices tab.
import { showToast } from '/crealika-ui-core/crealika-ui.js';

const $ = (id) => document.getElementById(id);
const PAGE = 50;
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * deps: api, el, option, size, clock from the page; collections(): their state; languageName(code);
 * refresh(): reads the page state again; onUse(collection, voice, file): the chosen clip as a File.
 */
export function createCollections({ api, el, option, size, clock, collections, languageName, refresh, onUse }) {
  let current = null;
  // The filters and the list shown for them; a newer search makes older answers stale.
  let items = [];
  let total = 0;
  let turn = 0;
  let typing = null;
  let shown = '';

  const filtered = () => ['vc-search', 'vc-gender', 'vc-age', 'vc-delivery'].some((id) => $(id).value);
  const collection = () => collections().find((c) => c.id === current);
  const started = (c) => c.missingBytes < c.size;
  const act = (c, path, method = 'POST') => api(`/api/collections/${c.id}${path}`, { method }).then(refresh, (err) => showToast(err.message));

  function status(c) {
    if (c.download?.waiting) return 'Waiting for another download';
    const got = `${size(c.size - c.missingBytes)} of ${size(c.size)}`;
    if (c.download?.paused) return `Downloading: ${got}. Hugging Face asked to wait a few minutes; the download goes on by itself.`;
    if (c.download) return `Downloading: ${got}`;
    if (c.ready && c.damaged) return `Downloaded. ${c.damaged === 1 ? '1 file is' : `${c.damaged} files are`} damaged on Hugging Face and left out.`;
    if (c.ready) return 'Downloaded';
    if (c.error) return `Download failed: ${c.error}`;
    return started(c) ? `Partly downloaded: ${got}` : `Not downloaded · ${size(c.size)}`;
  }

  function button(label, onClick, primary = false) {
    const b = el('button', { className: `cr-button${primary ? ' cr-button-primary' : ''}`, type: 'button', textContent: label });
    b.addEventListener('click', onClick);
    return b;
  }

  // The state of a download with its buttons, for the card and the window.
  function progress(c) {
    const actions = [];
    if (!c.ready && !c.download) actions.push(button(started(c) ? 'Resume' : 'Download', () => act(c, '/download'), true));
    if (c.download) actions.push(button('Pause', () => act(c, '/cancel')));
    return {
      actions,
      nodes: [
        el('p', { className: `voice-hint${c.error && !c.download ? ' is-error' : ' muted'}`, textContent: status(c) }),
        c.download ? el('div', { className: 'cr-busy-track' }, el('div', { className: 'cr-busy-bar', style: `width: ${Math.round((1 - c.missingBytes / c.size) * 100)}%` })) : null,
      ],
    };
  }

  function card(c) {
    const { actions, nodes } = progress(c);
    if (started(c)) actions.unshift(button('Browse', () => open(c.id), c.ready));
    if (started(c) && !c.download) {
      actions.push(button('Remove', () => {
        if (confirm(`Remove ${c.name} (${size(c.size - c.missingBytes)}) from this computer? Voices already made from it stay.`)) act(c, '', 'DELETE');
      }));
    }
    return el('li', { className: 'voice-panel voice-model' },
      el('div', { className: 'voice-model-head' },
        el('h3', { textContent: c.name }),
        el('span', { className: `voice-badge${c.ready ? ' is-ready' : ''}`, textContent: c.ready ? 'Downloaded' : 'Optional' })),
      el('p', { textContent: c.summary }),
      el('p', { className: 'muted', textContent: `Languages: ${c.languages.map(languageName).join(', ')}` }),
      el('p', { className: 'muted voice-small' }, 'License: ', el('a', { href: c.source, target: '_blank', rel: 'noopener', textContent: c.license }), ` · ${size(c.size)}`),
      c.notice ? el('p', { className: 'voice-hint', textContent: c.notice }) : null,
      nodes,
      actions.length ? el('div', { className: 'voice-row' }, actions) : null);
  }

  // ---- listening ----

  const player = new Audio();
  let playing = null;
  function stop() {
    player.pause();
    playing = null;
    marks();
  }
  function marks() {
    for (const b of $('vc-list').querySelectorAll('.voice-play')) {
      const on = b.dataset.id === playing;
      b.classList.toggle('is-playing', on);
      b.ariaLabel = `${on ? 'Stop' : 'Listen to'} ${b.dataset.name}`;
    }
  }
  const clipUrl = (v) => `/api/collections/${current}/voices/${encodeURIComponent(v.id)}/audio`;
  function play(v) {
    if (playing === v.id) return stop();
    playing = v.id;
    player.src = clipUrl(v);
    player.play().catch((err) => {
      if (err.name === 'AbortError' || playing !== v.id) return;
      stop();
      showToast('This clip could not be played');
    });
    marks();
  }
  player.addEventListener('ended', stop);

  // ---- the window ----

  async function use(v, b) {
    stop();
    b.disabled = true;
    try {
      const res = await fetch(clipUrl(v));
      if (!res.ok) throw new Error('This clip is missing; download the collection again');
      const type = res.headers.get('content-type');
      const file = new File([await res.blob()], `${v.name}.${type === 'audio/mpeg' ? 'mp3' : 'wav'}`, { type });
      if (onUse(collection(), v, file)) $('vc-dialog').close();
    } catch (err) {
      showToast(err.message);
    } finally {
      b.disabled = false;
    }
  }

  function row(v) {
    const listen = el('button', { className: 'voice-play', type: 'button' });
    Object.assign(listen.dataset, { id: v.id, name: v.name });
    listen.addEventListener('click', () => play(v));
    const choose = button('Use', () => use(v, choose));
    choose.ariaLabel = `Use ${v.name}`;
    const bits = [v.gender, v.age, v.delivery, v.duration && clock(v.duration), ...v.tags].filter(Boolean);
    return el('li', { className: 'voice-clip' },
      listen,
      el('div', { className: 'voice-clip-text' },
        el('p', { className: 'voice-clip-name', textContent: v.name }),
        el('p', { className: 'muted voice-small', textContent: bits.join(' · ') }),
        v.description ? el('p', { className: 'voice-small', textContent: v.description }) : null,
        v.credit ? el('p', { className: 'muted voice-small', textContent: v.credit }) : null),
      choose);
  }

  function choices(id, any, values) {
    const select = $(id);
    const keep = values.includes(select.value) ? select.value : '';
    select.replaceChildren(option('', any), ...values.map((v) => option(v, capital(v), { selected: v === keep })));
    select.closest('.cr-field').hidden = !values.length;
  }

  async function load(more = false) {
    clearTimeout(typing);
    const mine = ++turn;
    const c = collection();
    if (!c) return;
    const query = new URLSearchParams({ q: $('vc-search').value, gender: $('vc-gender').value, age: $('vc-age').value, delivery: $('vc-delivery').value, offset: more ? items.length : 0, limit: PAGE });
    try {
      const page = await api(`/api/collections/${c.id}/voices?${query}`);
      if (mine !== turn) return;
      if (!more) {
        stop();
        choices('vc-age', 'Any age', page.ages);
        choices('vc-delivery', 'Any delivery', page.deliveries);
        $('vc-list').replaceChildren();
        $('vc-list').scrollTop = 0;
      }
      items = more ? [...items, ...page.items] : page.items;
      total = page.total;
      $('vc-list').append(...page.items.map(row));
      marks();
      $('vc-more').hidden = items.length >= total;
      $('vc-count').textContent = `${total.toLocaleString('en')} ${total === 1 ? 'voice' : 'voices'}`;
      $('vc-empty').hidden = total > 0;
      $('vc-empty').textContent = filtered() ? 'No voices match.' : c.download ? 'The first voices are on their way.' : 'Download the collection to listen to its voices.';
    } catch (err) {
      if (mine === turn) showToast(err.message);
    }
  }

  function renderDialog() {
    const c = collection();
    if (!c) return;
    const { actions, nodes } = progress(c);
    $('vc-state').replaceChildren(...(c.ready ? [] : [...nodes.filter(Boolean), el('div', { className: 'voice-row' }, actions)]));
    $('vc-notice').textContent = c.notice ?? '';
    $('vc-filters').hidden = !started(c);
    // The list appears with the first clips and is read again when the download ends; in between it stays as it is.
    const key = `${c.id} ${started(c)} ${c.ready} ${Boolean(c.download)}`;
    // Until the first clip there is nothing to keep.
    if (key !== shown || (c.download && !total && !filtered())) {
      shown = key;
      load();
    }
  }

  function open(id) {
    const list = collections();
    current = id ?? current ?? (list.find((c) => c.ready) ?? list.find(started) ?? list[0])?.id;
    $('vc-collection').replaceChildren(...list.map((c) => option(c.id, `${c.name} (${c.languages.map(languageName).join(', ')})`, { selected: c.id === current })));
    renderDialog();
    $('vc-dialog').showModal();
  }

  $('vc-collection').addEventListener('change', () => {
    current = $('vc-collection').value;
    $('vc-search').value = '';
    $('vc-gender').value = '';
    renderDialog();
  });
  $('vc-search').addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(load, 250);
  });
  for (const id of ['vc-gender', 'vc-age', 'vc-delivery']) $(id).addEventListener('change', () => load());
  $('vc-more').addEventListener('click', () => load(true));
  $('vc-close').addEventListener('click', () => $('vc-dialog').close());
  $('vc-dialog').addEventListener('close', stop);

  return {
    card,
    open,
    // Whether the page state has to be read again and again.
    busy: () => $('vc-dialog').open || collections().some((c) => c.download),
    render() {
      if ($('vc-dialog').open) renderDialog();
    },
  };
}
