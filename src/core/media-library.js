import { MEMORY_FILE_SIZE } from './transfer.js';

const PAGE_SIZE = 24;
const mediaId = /^[a-f\d]{8}-?[a-f\d]{4}-?[a-f\d]{4}-?[a-f\d]{4}-?[a-f\d]{12}$/i;

function serverUrl(address) {
  let url;
  try { url = new URL(address); } catch { throw new Error('Enter the full server URL, including https://.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS server URL without credentials or query parameters. HTTP is available for localhost.');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

async function mediaBlob(response, limit) {
  const type = response.headers.get('content-type')?.split(';')[0] || '';
  if (type === 'text/html' || type === 'application/json') {
    await response.body?.cancel();
    throw new Error('The server returned a page instead of a media file. Check its URL and permissions.');
  }
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('This item exceeds the import limit. Download it from the library and choose the local file.');
  }
  if (!response.body) throw new Error('The server returned an empty media response.');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error('This item exceeds the import limit. Download it from the library and choose the local file.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (!total) throw new Error('The server returned an empty media response.');
  return new Blob(chunks, { type });
}

export async function connectMediaLibrary(provider, { address, username, secret, signal }) {
  const base = serverUrl(address);
  const jellyfin = provider === 'jellyfin';
  const immichApi = !jellyfin && base.pathname.endsWith('/api/') ? '' : 'api/';
  const deviceId = Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
  const client = `MediaBrowser Client="Knot", Device="Browser", DeviceId="${deviceId}", Version="1.0.0"`;
  let headers = jellyfin ? { Authorization: client } : { 'x-api-key': secret };
  let userId;

  async function request(path, { body, method = body === undefined ? 'GET' : 'POST', signal: requestSignal } = {}) {
    let response;
    try {
      response = await fetch(new URL(path, base), {
        method, signal: requestSignal, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
        headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('Could not reach the library. Check the URL, HTTPS certificate, and CORS settings.');
    }
    if (response.status === 401 || response.status === 403) throw new Error('The library denied access. Check your credentials and library permissions.');
    if (!response.ok) throw new Error(`The library returned HTTP ${response.status}. Check the server URL and API version.`);
    return response;
  }

  if (jellyfin) {
    const response = await request('Users/AuthenticateByName', { body: { Username: username, Pw: secret }, signal });
    const auth = await response.json();
    if (typeof auth?.AccessToken !== 'string' || typeof auth?.User?.Id !== 'string') {
      throw new Error('Jellyfin did not return a user session.');
    }
    userId = auth.User.Id;
    headers = { Authorization: `${client}, Token="${encodeURIComponent(auth.AccessToken)}"` };
  } else {
    headers = { 'x-api-key': secret.trim() };
  }

  return {
    async list(query, page, requestSignal) {
      if (jellyfin) {
        const params = new URLSearchParams({ userId, recursive: 'true', includeItemTypes: 'Movie,Episode,Video,MusicVideo',
          sortBy: 'SortName', startIndex: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE, ...(query && { searchTerm: query }) });
        const response = await request(`Items?${params}`, { signal: requestSignal });
        const result = await response.json();
        if (!Array.isArray(result?.Items)) throw new Error('Jellyfin returned an unrecognized library response.');
        return {
          items: result.Items.filter(item => typeof item?.Id === 'string' && mediaId.test(item.Id)).map(item => ({
            id: item.Id, name: [item.SeriesName, item.Name].filter(Boolean).join(' · ') || 'Video',
          })),
          more: Number(result.TotalRecordCount) > page * PAGE_SIZE,
        };
      }
      const response = await request(`${immichApi}search/metadata`, { signal: requestSignal,
        body: { type: 'IMAGE', page, size: PAGE_SIZE, ...(query && { originalFileName: query }) } });
      const result = await response.json();
      if (!Array.isArray(result?.assets?.items)) throw new Error('Immich returned an unrecognized library response.');
      return {
        items: result.assets.items.filter(item => typeof item?.id === 'string' && mediaId.test(item.id) && item.type === 'IMAGE').map(item => ({
          id: item.id, name: item.originalFileName || 'Photo',
        })),
        more: Boolean(result.assets.nextPage),
      };
    },
    async file(item, requestSignal) {
      const id = encodeURIComponent(item.id);
      const path = jellyfin ? `Videos/${id}/stream?static=true` : `${immichApi}assets/${id}/original`;
      const blob = await mediaBlob(await request(path, { signal: requestSignal }), MEMORY_FILE_SIZE);
      return new File([blob], item.name, { type: blob.type });
    },
    async thumbnail(item, requestSignal) {
      const path = `${immichApi}assets/${encodeURIComponent(item.id)}/thumbnail?size=thumbnail`;
      const blob = await mediaBlob(await request(path, { signal: requestSignal }), 4 * 1024 * 1024);
      if (!blob.type.startsWith('image/')) throw new Error('Immich did not return an image preview.');
      return blob;
    },
    disconnect() {
      if (jellyfin) void request('Sessions/Logout', { method: 'POST', signal: AbortSignal.timeout(3000) }).catch(() => {});
      headers = {};
    },
  };
}
