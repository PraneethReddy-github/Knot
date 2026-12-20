import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnotServer } from '../server.js';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.KNOT_PLAYWRIGHT_MODULE || 'playwright');
const large = process.argv.includes('--large');
const dir = await mkdtemp(join(tmpdir(), 'knot-e2e-'));
const profile = join(dir, 'receiver');
const { server, signaling } = createKnotServer();
const launch = { headless: true, ...(process.env.KNOT_BROWSER_CHANNEL && { channel: process.env.KNOT_BROWSER_CHANNEL }) };
let browser;
let diskReceiver;

async function hash(path) {
  const checksum = createHash('sha256');
  for await (const chunk of createReadStream(path)) checksum.update(chunk);
  return checksum.digest('hex');
}

async function findSizedFile(directory, size) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isFile() && (await stat(path)).size === size) return path;
    if (entry.isDirectory()) {
      const match = await findSizedFile(path, size);
      if (match) return match;
    }
  }
}

async function readZip(path) {
  const zip = await readFile(path);
  const end = zip.length - 22;
  const entries = {};
  let cursor = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    const size = zip.readUInt32LE(cursor + 20);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const local = zip.readUInt32LE(cursor + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26);
    const name = zip.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    entries[name] = createHash('sha256').update(zip.subarray(start, start + size)).digest('hex');
    cursor += 46 + nameLength;
  }
  return entries;
}

try {
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch(launch);
  const host = await browser.newPage();
  await host.goto(base);
  await host.getByRole('button', { name: 'Create room' }).click();
  await host.locator('#room-code-display').waitFor();
  const invite = host.url();
  const guestA = await browser.newPage();
  const guestB = await browser.newPage();
  const guestContext = guestA.context();
  await guestA.addInitScript(() => {
    const sockets = [];
    const peers = [];
    const watchFileChannel = (channel) => {
      if (channel.label !== 'knot-file') return;
      channel.addEventListener('message', ({ data }) => {
        if (window.countTestBytes && data instanceof ArrayBuffer) {
          window.receivedTestBytes += data.byteLength;
        }
      });
    };
    window.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); if (new URL(args[0]).pathname === '/ws') sockets.push(this); }
    };
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...args) {
        super(...args);
        peers.push(this);
        this.addEventListener('datachannel', ({ channel }) => watchFileChannel(channel));
      }
      createDataChannel(...args) {
        const channel = super.createDataChannel(...args);
        watchFileChannel(channel);
        return channel;
      }
    };
    window.cutRoomTransport = () => {
      for (const peer of peers) peer.close();
      for (const socket of sockets) socket.close(4001);
    };
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
  });
  for (const guest of [guestA, guestB]) await guest.goto(invite);
  await host.getByLabel('Send to').waitFor();

  const content = Buffer.alloc(6 * 1024 * 1024 + 19, 0x7d);
  const files = [
    { name: 'group.bin', mimeType: 'application/octet-stream', buffer: content },
    { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
  ];
  await host.locator('#file-input').setInputFiles(files);
  for (const file of files) await guestA.getByRole('button', { name: `Accept ${file.name}` }).click();
  await guestB.getByRole('button', { name: 'Accept all' }).click();
  for (const guest of [guestA, guestB]) {
    for (const file of files) {
      const [download] = await Promise.all([
        guest.waitForEvent('download'), guest.getByRole('link', { name: `Download ${file.name}` }).click(),
      ]);
      const expected = createHash('sha256').update(file.buffer).digest('hex');
      assert.equal(await hash(await download.path()), expected);
      assert.equal(download.suggestedFilename(), file.name);
    }
  }
  console.log('Passed group delivery of two files to two recipients, including exact bytes and an empty file.');

  const [archive] = await Promise.all([
    guestB.waitForEvent('download'), guestB.getByRole('button', { name: 'Download all as ZIP' }).click(),
  ]);
  assert.match(archive.suggestedFilename(), /^knot-[A-Z0-9]+\.zip$/);
  assert.deepEqual(await readZip(await archive.path()), Object.fromEntries(files.map(file => [
    file.name, createHash('sha256').update(file.buffer).digest('hex'),
  ])));
  console.log('Passed Accept all and Download all as ZIP.');

  // Throttle actual RTC writes so an outage happens after data arrives and before completion.
  await host.evaluate(() => {
    const original = RTCDataChannel.prototype.send;
    window.pauseTransferTraffic = true;
    RTCDataChannel.prototype.send = function (data) {
      if (window.pauseTransferTraffic && data instanceof ArrayBuffer) {
        window.sentTestFrames = (window.sentTestFrames || 0) + 1;
        if (window.sentTestFrames > 100) return;
      }
      return original.call(this, data);
    };
  });
  const retryFile = { ...files[0], name: 'interrupt.bin' };
  await guestA.evaluate(() => {
    window.receivedTestBytes = 0;
    window.countTestBytes = true;
  });
  await host.locator('#file-input').setInputFiles(retryFile);
  const incoming = guestA.locator('.transfer-item').filter({ hasText: retryFile.name });
  await incoming.getByRole('button', { name: `Accept ${retryFile.name}` }).click();
  await guestA.waitForFunction(() => window.receivedTestBytes >= 1024 * 1024);
  assert.ok(await guestA.evaluate(() => window.receivedTestBytes) < content.byteLength);
  await guestA.evaluate(() => window.cutRoomTransport());
  await guestContext.setOffline(true);
  await incoming.filter({ hasText: 'Failed' }).waitFor();
  const retry = host.getByRole('button', { name: `Retry ${retryFile.name}` });
  await retry.waitFor();
  assert.equal(await incoming.getByRole('link', { name: `Download ${retryFile.name}` }).count(), 0);
  await host.evaluate(() => { window.pauseTransferTraffic = false; });
  await guestContext.setOffline(false);
  await host.getByLabel('Send to').waitFor({ timeout: 20_000 });
  await retry.click();
  await incoming.getByRole('button', { name: `Accept ${retryFile.name}` }).click();
  const [recovered] = await Promise.all([
    guestA.waitForEvent('download'), incoming.getByRole('link', { name: `Download ${retryFile.name}` }).click(),
  ]);
  assert.equal(await hash(await recovered.path()), createHash('sha256').update(retryFile.buffer).digest('hex'));
  console.log('Passed mid-transfer disconnection, failure UI, reconnect, and byte-exact retry from the start.');

  if (large) {
    diskReceiver = await chromium.launchPersistentContext(profile, launch);
    await diskReceiver.addInitScript(() => {
      // Headless Chromium cannot drive the OS save dialog. Use its real disk-backed writable.
      window.showSaveFilePicker = async () => {
        const root = await navigator.storage.getDirectory();
        return root.getFileHandle('received.bin', { create: true });
      };
    });
    const receiver = diskReceiver.pages()[0];
    await receiver.goto(invite);
    const size = 3 * 1024 ** 3 + 73;
    const filename = 'large.bin';
    const input = join(dir, filename);
    const handle = await open(input, 'w');
    try {
      await handle.truncate(size);
      for (const offset of [0, 1024 ** 3, 2 * 1024 ** 3 + 29, size - 61]) {
        await handle.write(Buffer.from(`Knot file marker at ${offset}`), 0, undefined, offset);
      }
    } finally { await handle.close(); }
    const expected = await hash(input);
    await host.locator('#file-input').setInputFiles(input);
    const unsupported = guestA.getByRole('button', { name: `Save to disk ${filename}` });
    await unsupported.waitFor();
    assert.equal(await unsupported.isDisabled(), true);
    await receiver.getByRole('button', { name: `Save to disk ${filename}` }).click();
    await receiver.getByText('Saved to disk', { exact: false }).waitFor({ timeout: 600_000 });
    const output = await findSizedFile(profile, size);
    assert.ok(output, 'Chromium did not commit the expected disk file');
    assert.equal(await hash(output), expected);
    console.log(`Passed direct-to-disk transfer of ${size} bytes, SHA-256 ${expected}.`);
  }
} finally {
  await diskReceiver?.close();
  await browser?.close();
  signaling.close();
  await new Promise(resolve => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
