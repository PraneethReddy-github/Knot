import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, createZip } from '../src/utils/zip.js';

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('createZip stores each file with a unique safe name', async () => {
  const files = [
    { name: 'notes.txt', blob: new Blob(['hello']) },
    { name: 'notes.txt', blob: new Blob(['world!']) },
    { name: '../über/clip.mp4', blob: new Blob([new Uint8Array(70_000).fill(7)]) },
  ];
  const zip = new Uint8Array(await (await createZip(files)).arrayBuffer());
  const view = new DataView(zip.buffer);
  const decoder = new TextDecoder();

  const end = zip.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  assert.equal(view.getUint16(end + 10, true), 3);

  let cursor = view.getUint32(end + 16, true);
  const entries = [];
  for (let i = 0; i < 3; i++) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50);
    const crc = view.getUint32(cursor + 16, true);
    const size = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const local = view.getUint32(cursor + 42, true);
    const name = decoder.decode(zip.subarray(cursor + 46, cursor + 46 + nameLength));
    assert.equal(view.getUint32(local, true), 0x04034b50);
    const start = local + 30 + view.getUint16(local + 26, true);
    const data = zip.subarray(start, start + size);
    assert.equal(crc32(data), crc);
    entries.push({ name, size });
    cursor += 46 + nameLength;
  }
  assert.deepEqual(entries, [
    { name: 'notes.txt', size: 5 },
    { name: 'notes (2).txt', size: 6 },
    { name: '__über_clip.mp4', size: 70_000 },
  ]);
});
