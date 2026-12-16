import { bytesToHex, utf8ToBytes } from './hex.ts';
import { keccak256 } from '../crypto/keccak.ts';

export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export type AddressChecksumFormat =
  | 'checksummed'
  | 'lowercase'
  | 'uppercase'
  | 'invalid-checksum'
  | 'invalid';

export function isValidAddress(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_RE.test(value);
}

export function isZeroAddress(value: string): boolean {
  return value.toLowerCase() === ZERO_ADDRESS;
}

export function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * EIP-55 mixed-case checksum encoding. Uses the Keccak-256 (not SHA3-256)
 * hash of the lowercase hex address.
 */
export function toChecksumAddress(address: string): string {
  if (!ADDRESS_RE.test(address)) {
    throw new Error('Cannot checksum an invalid EVM address');
  }
  const lower = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak256(utf8ToBytes(lower))).slice(2);
  let output = '0x';
  for (let i = 0; i < 40; i += 1) {
    const char = lower[i];
    if (char >= '0' && char <= '9') {
      output += char;
    } else {
      output += Number.parseInt(hash[i], 16) >= 8 ? char.toUpperCase() : char;
    }
  }
  return output;
}

export function classifyAddressChecksum(address: string): AddressChecksumFormat {
  if (!ADDRESS_RE.test(address)) return 'invalid';
  const body = address.slice(2);
  const checksummed = toChecksumAddress(address);
  if (address === checksummed) return 'checksummed';
  if (body === body.toLowerCase()) return 'lowercase';
  if (body === body.toUpperCase()) return 'uppercase';
  return 'invalid-checksum';
}
