const COLORS = ['#805034', '#546a45', '#486777', '#865565', '#71577d', '#745b3d'];
const STORAGE_KEY = 'knot_identity';
let identity;

function detectDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Guest';
}

export function getIdentity() {
  if (identity) return identity;
  let profile;
  try { profile = JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch {}
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  identity = {
    id: 'kn_' + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    name: typeof profile?.name === 'string' && profile.name.trim() ? profile.name.trim().slice(0, 40) : detectDeviceName(),
    color: /^#[0-9a-f]{6}$/i.test(profile?.color) ? profile.color : COLORS[bytes[0] % COLORS.length],
  };
  return identity;
}

export function updateIdentity({ name }) {
  const current = getIdentity();
  identity = { ...current, name: name.trim().slice(0, 40) || current.name };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ name: identity.name, color: identity.color })); } catch {}
  return identity;
}

export function getInitial(name) {
  return (Array.from(name || '?')[0] || '?').toUpperCase();
}
