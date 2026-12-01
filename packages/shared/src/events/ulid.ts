import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;

function encode(value: bigint, length: number): string {
  let remaining = value;
  let output = '';
  for (let index = 0; index < length; index += 1) {
    output = ALPHABET[Number(remaining & 31n)] + output;
    remaining >>= 5n;
  }
  return output;
}

/** Generate a 26-character ULID without adding a runtime dependency. */
export function generateUlid(now: number = Date.now()): string {
  if (!Number.isFinite(now) || now < 0) {
    throw new TypeError('ULID timestamp must be a non-negative finite number');
  }
  const timestamp = BigInt(Math.floor(now));
  const random = randomBytes(RANDOM_LENGTH);
  let randomValue = 0n;
  for (const byte of random) {
    randomValue = (randomValue << 8n) | BigInt(byte);
  }
  return encode(timestamp, TIME_LENGTH) + encode(randomValue, RANDOM_LENGTH);
}

export function isUlid(value: string): boolean {
  return value.length === 26 && [...value].every((character) => ALPHABET.includes(character));
}
