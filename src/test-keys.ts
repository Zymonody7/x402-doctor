import { createHash } from 'node:crypto';
import { privateKeyToAddress } from './crypto/secp256k1.ts';
import { toChecksumAddress } from './util/address.ts';

/**
 * Public, deterministic, TEST-ONLY keys. Anyone can read them from source.
 * They must never receive real funds. They exist so offline payments and the
 * local mock facilitator are reproducible without a wallet extension or RPC.
 */
function derivePublicTestKey(label: string): string {
  return '0x' + createHash('sha256').update(label, 'utf8').digest('hex');
}

export const TEST_PAYER_PRIVATE_KEY = derivePublicTestKey(
  'x402-doctor deterministic TEST payer key; public test material, never use with real funds',
);

const TEST_MOCK_PAYEE_PRIVATE_KEY = derivePublicTestKey(
  'x402-doctor deterministic MOCK payee key; public test material, never use with real funds',
);

function checksummedAddressOf(privateKey: string): string {
  return toChecksumAddress(privateKeyToAddress(privateKey));
}

export const TEST_PAYER_ADDRESS = checksummedAddressOf(TEST_PAYER_PRIVATE_KEY);
export const MOCK_PAYEE_ADDRESS = checksummedAddressOf(TEST_MOCK_PAYEE_PRIVATE_KEY);
