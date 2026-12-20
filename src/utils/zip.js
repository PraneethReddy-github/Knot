// Minimal ZIP writer: stored entries (no compression), UTF-8 names.
// shortcut: no ZIP64, so the archive and each entry must stay under 4 GiB. The in-browser download budget is far below that.
const ZIP_LIMIT = 0xffffffff;
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

export function crc32(bytes, crc = 0) {
  crc = ~crc;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

async function blobCrc(blob) {
  const reader = blob.stream().getReader();
  let crc = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return crc;
    crc = crc32(value, crc);
  }
}

function uniqueNames(names) {
  const used = new Set();
  return names.map((raw) => {
    const clean = String(raw).replace(/[\\/:*?"<>|\0-\x1f]/g, '_').replace(/^\.+/, '_') || 'file';
    const dot = clean.lastIndexOf('.');
    const [base, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ''];
    let name = clean;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})${ext}`;
    used.add(name.toLowerCase());
    return name;
  });
}

export async function createZip(entries, date = new Date()) {
  const encoder = new TextEncoder();
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((Math.max(date.getFullYear(), 1980) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const names = uniqueNames(entries.map(entry => entry.name));
  const parts = [];
  const central = [];
  let offset = 0;

  for (const [index, { blob }] of entries.entries()) {
    const name = encoder.encode(names[index]);
    const crc = await blobCrc(blob);
    const header = (signature, size) => {
      const buffer = new DataView(new ArrayBuffer(size + name.length));
      buffer.setUint32(0, signature, true);
      return buffer;
    };
    const local = header(0x04034b50, 30);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(10, time, true);
    local.setUint16(12, day, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, name.length, true);
    new Uint8Array(local.buffer).set(name, 30);

    const entry = header(0x02014b50, 46);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(12, time, true);
    entry.setUint16(14, day, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, blob.size, true);
    entry.setUint32(24, blob.size, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    new Uint8Array(entry.buffer).set(name, 46);

    parts.push(local.buffer, blob);
    central.push(entry.buffer);
    offset += local.byteLength + blob.size;
    if (offset > ZIP_LIMIT) throw new RangeError('The selected files are too large for one ZIP archive.');
  }

  const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}
