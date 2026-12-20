import assert from 'node:assert/strict';
import test from 'node:test';
import { connectMediaLibrary } from '../src/core/media-library.js';

const id = 'a45a9593-769a-4ded-aa31-893fb406274e';

function mockLibrary(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return respond(url, options);
  });
  return calls;
}

test('loads Jellyfin using a user session and imports an authorized video', async t => {
  const calls = mockLibrary(t, (url, options) => {
    assert.equal(url.origin, 'https://library.test');
    if (url.pathname.endsWith('/AuthenticateByName')) {
      assert.deepEqual(JSON.parse(options.body), { Username: 'viewer', Pw: 'fixture-password' });
      assert.ok(!options.headers.Authorization.includes('Token='));
      return Response.json({ AccessToken: 'fixture-token', User: { Id: id } });
    }
    assert.match(options.headers.Authorization, /Token="fixture-token"/);
    assert.ok(!url.href.includes('fixture-token'));
    if (url.pathname === '/jellyfin/Items') {
      assert.equal(url.searchParams.get('userId'), id);
      assert.equal(url.searchParams.get('searchTerm'), 'Trail');
      return Response.json({ Items: [{ Id: id, Name: 'Trail' }, { Id: '..', Name: 'Invalid' }], TotalRecordCount: 2 });
    }
    if (url.pathname.endsWith('/Logout')) return new Response(null, { status: 204 });
    assert.equal(url.pathname, `/jellyfin/Videos/${id}/stream`);
    assert.equal(url.searchParams.get('static'), 'true');
    return new Response('video-bytes', { headers: { 'Content-Type': 'video/webm' } });
  });
  const library = await connectMediaLibrary('jellyfin', { address: 'https://library.test/jellyfin', username: 'viewer', secret: 'fixture-password' });
  const { items } = await library.list('Trail', 1);
  assert.deepEqual(items, [{ id, name: 'Trail' }]);
  const file = await library.file(items[0]);
  assert.equal(file.name, 'Trail');
  assert.equal(file.type, 'video/webm');
  assert.equal(await file.text(), 'video-bytes');
  library.disconnect();
  assert.equal(calls.at(-1).options.method, 'POST');
});

test('lists Immich photos and separates previews from shared originals', async t => {
  mockLibrary(t, (url, options) => {
    assert.equal(options.headers['x-api-key'], 'fixture-key');
    assert.ok(!url.href.includes('fixture-key'));
    if (url.pathname === '/api/search/metadata') {
      assert.deepEqual(JSON.parse(options.body), { type: 'IMAGE', page: 2, size: 24, originalFileName: 'garden' });
      return Response.json({ assets: { nextPage: '3', items: [{ id, type: 'IMAGE', originalFileName: 'garden.jpg' }] } });
    }
    if (url.pathname.endsWith('/thumbnail')) return new Response('preview', { headers: { 'Content-Type': 'image/jpeg' } });
    assert.equal(url.pathname, `/api/assets/${id}/original`);
    return new Response('original', { headers: { 'Content-Type': 'image/jpeg' } });
  });
  const library = await connectMediaLibrary('immich', { address: 'https://photos.test/api', secret: 'fixture-key' });
  const { items, more } = await library.list('garden', 2);
  assert.equal(more, true);
  assert.equal(await (await library.thumbnail(items[0])).text(), 'preview');
  const file = await library.file(items[0]);
  assert.equal(file.name, 'garden.jpg');
  assert.equal(await file.text(), 'original');
  library.disconnect();
});

test('blocks insecure library URLs and over-limit media payloads', async t => {
  const calls = mockLibrary(t, () => new Response('not read', {
    headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(1024 ** 3) },
  }));
  await assert.rejects(connectMediaLibrary('immich', { address: 'http://photos.test', secret: 'fixture-key' }), /HTTPS/);
  await assert.rejects(connectMediaLibrary('immich', { address: 'https://person:secret@photos.test', secret: 'fixture-key' }), /without credentials/);
  assert.equal(calls.length, 0);
  const library = await connectMediaLibrary('immich', { address: 'https://photos.test', secret: 'fixture-key' });
  await assert.rejects(library.file({ id, name: 'large.jpg' }), /import limit/);
});
