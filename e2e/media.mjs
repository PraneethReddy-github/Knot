import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createKnotServer } from '../server.js';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.KNOT_PLAYWRIGHT_MODULE || 'playwright');
const launch = { headless: true, ...(process.env.KNOT_BROWSER_CHANNEL && { channel: process.env.KNOT_BROWSER_CHANNEL }) };
const id = 'a45a9593-769a-4ded-aa31-893fb406274e';
const dir = await mkdtemp(join(tmpdir(), 'knot-library-'));
const videoPath = join(dir, 'trail.webm');
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64');
const { server, signaling } = createKnotServer();
const recorded = [];
let base;
let video;
let browser;
const library = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', base);
  res.setHeader('Access-Control-Allow-Headers', 'authorization, x-api-key, content-type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  recorded.push(req.url);
  const path = new URL(req.url, 'http://localhost').pathname;
  const json = (body) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  if (path === '/jellyfin/Users/AuthenticateByName') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { Username, Pw } = JSON.parse(body);
    if (Username !== 'viewer' || Pw !== 'fixture-password') { res.writeHead(401).end(); return; }
    json({ AccessToken: 'fixture-token', User: { Id: id } });
  } else if (path.startsWith('/jellyfin/') && req.headers.authorization?.includes('Token="fixture-token"')) {
    if (path === '/jellyfin/Items') json({ Items: [{ Id: id, Name: 'Trail' }], TotalRecordCount: 1 });
    else if (path.endsWith('/stream')) res.writeHead(200, { 'Content-Type': 'video/webm' }).end(video);
    else if (path.endsWith('/Logout')) res.writeHead(204).end();
    else res.writeHead(404).end();
  } else if (path.startsWith('/photos/api/') && req.headers['x-api-key'] === 'fixture-key') {
    if (path.endsWith('/search/metadata')) json({ assets: { nextPage: null, items: [{ id, type: 'IMAGE', originalFileName: 'garden.png' }] } });
    else if (path.endsWith('/thumbnail') || path.endsWith('/original')) res.writeHead(200, { 'Content-Type': 'image/png' }).end(photo);
    else res.writeHead(404).end();
  } else res.writeHead(401).end();
});

function listen(httpServer) {
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${httpServer.address().port}`));
  });
}

try {
  await promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=176x100:rate=15', '-t', '4', '-c:v', 'libvpx', videoPath]);
  video = await readFile(videoPath);
  base = await listen(server);
  const service = await listen(library);
  browser = await chromium.launch(launch);
  const host = await browser.newPage();
  const guest = await browser.newPage();
  await host.goto(base);
  await host.getByRole('button', { name: 'Create room' }).click();
  await host.locator('#room-code-display').waitFor();
  await guest.goto(host.url());
  await host.waitForFunction(() => !document.querySelector('.file-drop-zone button').disabled);

  const jellyfin = host.locator('.media-library').filter({ hasText: 'Watch from Jellyfin' });
  await jellyfin.locator('summary').click();
  await jellyfin.getByLabel('Server URL').fill(`${service}/jellyfin`);
  await jellyfin.getByLabel('Username').fill('viewer');
  await jellyfin.getByLabel('Password').fill('incorrect');
  await jellyfin.getByRole('button', { name: 'Connect to Jellyfin' }).click();
  await jellyfin.getByText('The library denied access.', { exact: false }).waitFor();
  await jellyfin.getByLabel('Password').fill('fixture-password');
  await jellyfin.getByRole('button', { name: 'Connect to Jellyfin' }).click();
  await jellyfin.getByRole('button', { name: 'Play in room Trail' }).click();
  await host.getByRole('button', { name: 'Play', exact: true }).click();
  await guest.waitForFunction(() => document.getElementById('knot-video').getVideoPlaybackQuality().totalVideoFrames > 2);

  const immich = host.locator('.media-library').filter({ hasText: 'Share from Immich' });
  await immich.locator('summary').click();
  await immich.getByLabel('Server URL').fill(`${service}/photos`);
  await immich.getByLabel('API key').fill('fixture-key');
  await immich.getByRole('button', { name: 'Connect to Immich' }).click();
  await immich.getByRole('button', { name: 'Preview photo garden.png' }).click();
  await immich.getByRole('img', { name: 'garden.png' }).waitFor();
  await host.waitForFunction(() => document.querySelector('.library-preview img')?.naturalWidth > 0);
  await immich.getByRole('button', { name: 'Share photo' }).click();
  await guest.getByRole('button', { name: 'Accept garden.png' }).click();
  const [download] = await Promise.all([
    guest.waitForEvent('download'), guest.getByRole('link', { name: 'Download garden.png' }).click(),
  ]);
  assert.deepEqual(await readFile(await download.path()), photo);
  assert.ok(recorded.every(url => !url.includes('fixture-token') && !url.includes('fixture-key')));
  const stored = await host.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  assert.ok(!stored.includes('fixture-key') && !stored.includes('fixture-password') && !stored.includes('fixture-token'));
  console.log('Passed Jellyfin login rejection and authorized video playback on a guest, plus Immich preview and byte-exact photo sharing.');
} finally {
  await browser?.close();
  signaling.close();
  await Promise.all([server, library].map(httpServer => new Promise(resolve => httpServer.close(resolve))));
  await rm(dir, { recursive: true, force: true });
}
