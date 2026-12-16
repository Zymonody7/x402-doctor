/**
 * Keccak-256 as used by Ethereum (original Keccak padding 0x01..0x80, not the
 * FIPS-202 SHA3 padding 0x06..0x80). Implemented locally so the project has no
 * runtime dependencies and can run offline.
 */

const MASK64 = (1n << 64n) - 1n;
const RATE = 136; // bytes for Keccak-256

const ROUND_CONSTANTS: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

// Rotation offsets indexed by x + 5*y (x is the column, y the row).
const RHO: readonly number[] = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14,
];

function rotl64(value: bigint, shift: number): bigint {
  if (shift === 0) return value & MASK64;
  const s = BigInt(shift);
  return ((value << s) | (value >> (64n - s))) & MASK64;
}

function permute(state: bigint[]): void {
  const C = new Array<bigint>(5);
  const B = new Array<bigint>(25);

  for (let round = 0; round < 24; round += 1) {
    // Theta
    for (let x = 0; x < 5; x += 1) {
      C[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    for (let x = 0; x < 5; x += 1) {
      const D = C[(x + 4) % 5] ^ rotl64(C[(x + 1) % 5], 1);
      for (let y = 0; y < 5; y += 1) {
        state[x + 5 * y] ^= D;
      }
    }

    // Rho and Pi
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const targetX = y;
        const targetY = (2 * x + 3 * y) % 5;
        B[targetX + 5 * targetY] = rotl64(state[x + 5 * y], RHO[x + 5 * y]);
      }
    }

    // Chi
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const index = x + 5 * y;
        const next1 = ((x + 1) % 5) + 5 * y;
        const next2 = ((x + 2) % 5) + 5 * y;
        state[index] = (B[index] ^ ((~B[next1] & MASK64) & B[next2])) & MASK64;
      }
    }

    // Iota
    state[0] ^= ROUND_CONSTANTS[round];
  }
}

export function keccak256(input: Uint8Array | string): Uint8Array {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const paddedLength = Math.ceil((data.length + 1) / RATE) * RATE;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] ^= 0x01;
  padded[paddedLength - 1] ^= 0x80;

  const state = new Array<bigint>(25).fill(0n);
  for (let offset = 0; offset < paddedLength; offset += RATE) {
    for (let lane = 0; lane < RATE / 8; lane += 1) {
      let value = 0n;
      const base = offset + lane * 8;
      for (let byteIndex = 0; byteIndex < 8; byteIndex += 1) {
        value |= BigInt(padded[base + byteIndex]) << BigInt(8 * byteIndex);
      }
      state[lane] ^= value;
    }
    permute(state);
  }

  const output = new Uint8Array(32);
  for (let lane = 0; lane < 4; lane += 1) {
    let value = state[lane];
    for (let byteIndex = 0; byteIndex < 8; byteIndex += 1) {
      output[lane * 8 + byteIndex] = Number(value & 0xffn);
      value >>= 8n;
    }
  }
  return output;
}

export function keccak256Hex(input: Uint8Array | string): string {
  const bytes = keccak256(input);
  let hex = '0x';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}
