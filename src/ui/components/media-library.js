import { connectMediaLibrary } from '../../core/media-library.js';
import { el } from '../render.js';
import { icon } from '../icons.js';

export function createMediaLibrary(provider, onSelect, canSelect = () => true) {
  const jellyfin = provider === 'jellyfin';
  const name = jellyfin ? 'Jellyfin' : 'Immich';
  const address = el('input', { type: 'url', required: '', className: 'input-field', placeholder: 'https://media.example.com', autocomplete: 'off' });
  const username = el('input', { className: 'input-field', required: '', autocomplete: 'off' });
  const secret = el('input', { type: 'password', className: 'input-field', autocomplete: 'off', ...(!jellyfin && { required: '' }) });
  const search = el('input', { className: 'input-field', type: 'search', placeholder: jellyfin ? 'Search titles' : 'Search filenames', 'aria-label': jellyfin ? 'Search titles' : 'Search filenames' });
  const results = el('ul', { className: 'library-results', 'aria-label': `${name} results` });
  const status = el('p', { className: 'library-status', role: 'status', hidden: '' });
  const preview = el('figure', { className: 'library-preview', hidden: '' });
  let client;
  let controller;
  let imageUrl;
  let page = 1;
  let query = '';

  function clearPreview() {
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
    preview.hidden = true;
    preview.replaceChildren();
  }

  function setStatus(message, failed = false) {
    status.hidden = !message;
    status.textContent = message;
    status.dataset.state = failed ? 'error' : 'normal';
  }

  const button = (label, action, kind = 'secondary') => el('button', { type: 'button', className: `btn btn-${kind}`, onClick: action }, label);
  const previous = button('Previous', () => void list(page - 1));
  const next = button('Next', () => void list(page + 1));
  const pages = el('div', { className: 'library-pages', hidden: '' }, previous, next);

  async function run(label, action) {
    controller?.abort();
    const operation = new AbortController();
    controller = operation;
    setStatus(label);
    try { await action(operation.signal); }
    catch (error) { if (!operation.signal.aborted) setStatus(error.message || 'The library request failed.', true); }
    finally { if (controller === operation) controller = undefined; }
  }

  async function useItem(item) {
    if (!canSelect()) {
      setStatus(jellyfin ? 'Video capture is unavailable in this browser.' : 'Wait for a room peer to connect before sharing a photo.', true);
      return;
    }
    await run(`Opening ${item.name}…`, async (signal) => {
      const file = await client.file(item, signal);
      if (signal.aborted) return;
      if (!canSelect()) {
        setStatus('The room is no longer ready to share this item.', true);
        return;
      }
      onSelect(file);
      setStatus('');
      container.open = false;
    });
  }

  function showPreview(item) {
    clearPreview();
    return run('Loading photo preview…', async (signal) => {
      const image = await client.thumbnail(item, signal);
      if (signal.aborted) return;
      imageUrl = URL.createObjectURL(image);
      preview.replaceChildren(el('img', { src: imageUrl, alt: item.name }), el('figcaption', {}, item.name),
        button('Share photo', () => void useItem(item), 'primary'), button('Close preview', clearPreview, 'ghost'));
      preview.hidden = false;
      setStatus('');
    });
  }

  async function list(targetPage) {
    clearPreview();
    results.replaceChildren();
    pages.hidden = true;
    await run(`Loading ${name}…`, async (signal) => {
      const data = await client.list(query, targetPage, signal);
      if (signal.aborted) return;
      page = targetPage;
      previous.disabled = page === 1;
      next.disabled = !data.more;
      pages.hidden = previous.disabled && next.disabled;
      for (const item of data.items) {
        const action = jellyfin ? button('Play in room', () => void useItem(item)) : button('Preview photo', () => void showPreview(item));
        action.setAttribute('aria-label', `${action.textContent} ${item.name}`);
        results.append(el('li', {}, el('span', { title: item.name }, item.name), action));
      }
      setStatus(data.items.length ? '' : 'No matching items.');
    });
  }

  const connectButton = el('button', { type: 'submit', className: 'btn btn-secondary' }, `Connect to ${name}`);
  const connectForm = el('form', { className: 'library-connect', onSubmit: async (event) => {
    event.preventDefault();
    connectButton.disabled = true;
    const enteredSecret = secret.value;
    secret.value = '';
    try {
      await run(`Connecting to ${name}…`, async (signal) => {
        const connected = await connectMediaLibrary(provider, { address: address.value.trim(), username: username.value.trim(), secret: enteredSecret, signal });
        if (signal.aborted) { connected.disconnect(); return; }
        client = connected;
        connectForm.hidden = true;
        browse.hidden = false;
      });
      if (client) await list(1);
    } finally { connectButton.disabled = false; }
  } },
    el('label', {}, 'Server URL', address),
    jellyfin ? el('label', {}, 'Username', username) : null,
    el('label', {}, jellyfin ? 'Password' : 'API key', secret),
    connectButton,
  );

  function disconnect() {
    controller?.abort();
    client?.disconnect();
    client = undefined;
    search.value = '';
    query = '';
    page = 1;
    results.replaceChildren();
    pages.hidden = true;
    clearPreview();
    setStatus('');
    browse.hidden = true;
    connectForm.hidden = false;
  }

  const browse = el('div', { hidden: '' },
    el('form', { className: 'library-search', onSubmit: (event) => {
      event.preventDefault();
      query = search.value.trim();
      void list(1);
    } }, search, el('button', { type: 'submit', className: 'btn btn-secondary' }, 'Search'), button('Disconnect', disconnect, 'ghost')),
    results, pages, preview,
  );
  const container = el('details', { className: 'media-library' },
    el('summary', {}, icon(jellyfin ? 'video' : 'file'), `${jellyfin ? 'Watch from' : 'Share from'} ${name}`),
    el('div', { className: 'library-body' }, connectForm, browse, status),
  );
  return { container, dispose: disconnect };
}
