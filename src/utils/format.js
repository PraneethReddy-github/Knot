export function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(Number.isInteger(value) ? 0 : 1)} ${units[i]}`;
}

export function formatSpeed(bytesPerSecond) {
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function formatDuration(ms) {
  const s = Math.ceil(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function fileIcon(type) {
  if (!type) return 'ph-file';
  if (type.startsWith('video/')) return 'ph-film-strip';
  if (type.startsWith('audio/')) return 'ph-music-note';
  if (type.startsWith('image/')) return 'ph-image';
  if (type.includes('pdf')) return 'ph-file-pdf';
  if (type.includes('zip') || type.includes('rar') || type.includes('tar')) return 'ph-file-zip';
  if (type.includes('text')) return 'ph-file-text';
  return 'ph-file';
}

// A file name safe on Windows, macOS, and Linux: no path separators, reserved characters, or leading dots.
export function safeFileName(name) {
  return String(name).replace(/[\\/:*?"<>|\0-\x1f]/g, '_').replace(/^\.+/, '_').slice(0, 255) || 'file';
}

// `photo.jpg` -> `photo (2).jpg`
export function numberedName(name, n) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}
