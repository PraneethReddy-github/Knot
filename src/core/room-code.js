const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 5;

export function isRoomCode(code) {
  return typeof code === 'string'
    && code.length === ROOM_CODE_LENGTH
    && [...code].every(char => ALPHABET.includes(char));
}

export function createRoomCode() {
  return Array.from(
    crypto.getRandomValues(new Uint8Array(ROOM_CODE_LENGTH)),
    value => ALPHABET[value % ALPHABET.length],
  ).join('');
}
