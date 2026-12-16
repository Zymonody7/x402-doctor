import { keccak256 } from './keccak.ts';
import { ADDRESS_RE } from '../util/address.ts';
import { bigIntToBytes32, bytesToHex, concatBytes, utf8ToBytes } from '../util/hex.ts';

export class Eip712Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Eip712Error';
  }
}

export interface Eip712Domain {
  name: string;
  version: string;
  chainId: number | bigint | string;
  verifyingContract: string;
}

export interface TransferWithAuthorizationMessage {
  from: string;
  to: string;
  value: bigint | string | number;
  validAfter: bigint | string | number;
  validBefore: bigint | string | number;
  nonce: string;
}

const DOMAIN_TYPE_STRING =
  'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';

const TRANSFER_WITH_AUTHORIZATION_TYPE_STRING =
  'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)';

export const EIP712_DOMAIN_TYPEHASH = keccak256(utf8ToBytes(DOMAIN_TYPE_STRING));
export const TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
  utf8ToBytes(TRANSFER_WITH_AUTHORIZATION_TYPE_STRING),
);

export const EIP712_TRANSFER_TYPES = [
  { name: 'from', type: 'address' },
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' },
  { name: 'validBefore', type: 'uint256' },
  { name: 'nonce', type: 'bytes32' },
] as const;

function parseUint(value: bigint | string | number, field: string): bigint {
  let result: bigint;
  if (typeof value === 'bigint') {
    result = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Eip712Error(`${field} must be a non-negative safe integer`);
    }
    result = BigInt(value);
  } else if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    result = BigInt(value);
  } else {
    throw new Eip712Error(`${field} must be a decimal uint256 value`);
  }
  if (result < 0n || result >= 1n << 256n) {
    throw new Eip712Error(`${field} is outside the uint256 range`);
  }
  return result;
}

function encodeAddress(address: string, field: string): Uint8Array {
  if (typeof address !== 'string' || !ADDRESS_RE.test(address)) {
    throw new Eip712Error(`${field} must be a 20-byte EVM address`);
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 20; i += 1) {
    bytes[12 + i] = Number.parseInt(address.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return bytes;
}

function encodeBytes32(value: string, field: string): Uint8Array {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Eip712Error(`${field} must be a 32-byte 0x-prefixed hex value`);
  }
  return Uint8Array.from(Buffer.from(value.slice(2), 'hex'));
}

function encodeUint(value: bigint | string | number, field: string): Uint8Array {
  return bigIntToBytes32(parseUint(value, field));
}

/** EIP-712 domain separator for the standard four-field domain. */
export function hashDomain(domain: Eip712Domain): Uint8Array {
  if (typeof domain.name !== 'string' || domain.name.length === 0) {
    throw new Eip712Error('domain.name must be a non-empty string');
  }
  if (typeof domain.version !== 'string' || domain.version.length === 0) {
    throw new Eip712Error('domain.version must be a non-empty string');
  }
  return keccak256(
    concatBytes(
      EIP712_DOMAIN_TYPEHASH,
      keccak256(utf8ToBytes(domain.name)),
      keccak256(utf8ToBytes(domain.version)),
      encodeUint(domain.chainId, 'domain.chainId'),
      encodeAddress(domain.verifyingContract, 'domain.verifyingContract'),
    ),
  );
}

export function domainSeparatorHex(domain: Eip712Domain): string {
  return bytesToHex(hashDomain(domain));
}

/** EIP-712 hashStruct for EIP-3009 TransferWithAuthorization. */
export function hashTransferWithAuthorization(
  message: TransferWithAuthorizationMessage,
): Uint8Array {
  return keccak256(
    concatBytes(
      TRANSFER_WITH_AUTHORIZATION_TYPEHASH,
      encodeAddress(message.from, 'authorization.from'),
      encodeAddress(message.to, 'authorization.to'),
      encodeUint(message.value, 'authorization.value'),
      encodeUint(message.validAfter, 'authorization.validAfter'),
      encodeUint(message.validBefore, 'authorization.validBefore'),
      encodeBytes32(message.nonce, 'authorization.nonce'),
    ),
  );
}

/** Full EIP-712 digest: keccak256(0x1901 || domainSeparator || hashStruct). */
export function digestTransferWithAuthorization(
  domain: Eip712Domain,
  message: TransferWithAuthorizationMessage,
): Uint8Array {
  const domainSeparator = hashDomain(domain);
  const structHash = hashTransferWithAuthorization(message);
  const prefix = new Uint8Array([0x19, 0x01]);
  return keccak256(concatBytes(prefix, domainSeparator, structHash));
}

export function digestToHex(digest: Uint8Array): string {
  return bytesToHex(digest);
}
