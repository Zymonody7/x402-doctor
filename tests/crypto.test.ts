import { test, expect, describe } from 'bun:test';
import { keccak256, keccak256Hex } from '../src/crypto/keccak.ts';
import {
  privateKeyToAddress,
  publicKeyFromPrivateKey,
  recoverAddress,
  signHash,
  parseSignatureHex,
  signatureToHex,
  verifySignature,
} from '../src/crypto/secp256k1.ts';
import {
  digestToHex,
  digestTransferWithAuthorization,
  domainSeparatorHex,
  EIP712_TRANSFER_TYPES,
  hashDomain,
  TRANSFER_WITH_AUTHORIZATION_TYPEHASH,
} from '../src/crypto/eip712.ts';
import { classifyAddressChecksum, toChecksumAddress, isValidAddress } from '../src/util/address.ts';
import { bytesToHex, utf8ToBytes } from '../src/util/hex.ts';
import {
  MOCK_PAYEE_ADDRESS,
  TEST_PAYER_ADDRESS,
  TEST_PAYER_PRIVATE_KEY,
} from '../src/test-keys.ts';

// Kept local so this file has no dependency on the rule-engine test helpers.
const PIEUSD = '0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A';
const USDCE = '0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e';

const KEY_ONE = '0x0000000000000000000000000000000000000000000000000000000000000001';
const ADDRESS_ONE = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';

describe('keccak256', () => {
  test('matches the empty-string vector', () => {
    expect(keccak256Hex('')).toBe(
      '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    );
  });

  test('matches the "abc" vector', () => {
    expect(keccak256Hex('abc')).toBe(
      '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45',
    );
  });

  test('matches the quick brown fox vector', () => {
    expect(keccak256Hex('The quick brown fox jumps over the lazy dog')).toBe(
      '0x4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15',
    );
  });

  test('matches an independent multi-block vector (300 a bytes)', () => {
    expect(keccak256Hex('a'.repeat(300))).toBe(
      '0x5b7e0e47a96f32a88b4f14ca177982790807c40e1a105742ba0fc1babe1ef826',
    );
  });

  test('accepts Uint8Array input and returns 32 bytes', () => {
    expect(keccak256(utf8ToBytes('abc')).length).toBe(32);
  });
});

describe('addresses and EIP-55', () => {
  test('derives the well-known address for private key 1', () => {
    const publicKey = publicKeyFromPrivateKey(KEY_ONE);
    expect(publicKey.length).toBe(65);
    expect(publicKey[0]).toBe(4);
    expect(privateKeyToAddress(KEY_ONE).toLowerCase()).toBe(ADDRESS_ONE.toLowerCase());
  });

  test('checksums known addresses', () => {
    expect(toChecksumAddress(ADDRESS_ONE.toLowerCase())).toBe(ADDRESS_ONE);
    expect(toChecksumAddress(USDCE.toLowerCase())).toBe(USDCE);
    expect(toChecksumAddress(PIEUSD.toLowerCase())).toBe(PIEUSD);
  });

  test('classifies lower, upper, checksummed and invalid mixed-case addresses', () => {
    expect(classifyAddressChecksum(USDCE)).toBe('checksummed');
    expect(classifyAddressChecksum(USDCE.toLowerCase())).toBe('lowercase');
    expect(classifyAddressChecksum(USDCE.toUpperCase().replace('0X', '0x'))).toBe('uppercase');
    const badCase = USDCE.slice(0, -1) + (USDCE.endsWith('e') ? 'E' : 'e');
    expect(classifyAddressChecksum(badCase)).toBe('invalid-checksum');
    expect(classifyAddressChecksum('0x1234')).toBe('invalid');
    expect(isValidAddress(badCase)).toBe(true);
  });

  test('test keys are valid checksummed addresses and distinct from assets', () => {
    expect(isValidAddress(TEST_PAYER_ADDRESS)).toBe(true);
    expect(isValidAddress(MOCK_PAYEE_ADDRESS)).toBe(true);
    expect(classifyAddressChecksum(TEST_PAYER_ADDRESS)).toBe('checksummed');
    expect(classifyAddressChecksum(MOCK_PAYEE_ADDRESS)).toBe('checksummed');
    expect(TEST_PAYER_ADDRESS.toLowerCase()).not.toBe(MOCK_PAYEE_ADDRESS.toLowerCase());
    expect(MOCK_PAYEE_ADDRESS.toLowerCase()).not.toBe(PIEUSD.toLowerCase());
    expect(MOCK_PAYEE_ADDRESS.toLowerCase()).not.toBe(USDCE.toLowerCase());
    expect(/^0x[0-9a-f]{64}$/.test(TEST_PAYER_PRIVATE_KEY)).toBe(true);
  });
});

describe('secp256k1 ECDSA', () => {
  test('signs a 32-byte digest deterministically and recovers the signer', () => {
    const digest = keccak256(utf8ToBytes('x402-doctor test digest'));
    const first = signHash(digest, KEY_ONE);
    const second = signHash(digest, KEY_ONE);
    expect(second).toEqual(first);
    expect(first.v === 27 || first.v === 28).toBe(true);
    expect(first.s <= 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n / 2n).toBe(true);
    const encoded = signatureToHex(first);
    expect(encoded).toMatch(/^0x[0-9a-f]{130}$/);
    const parsed = parseSignatureHex(encoded);
    expect(parsed).not.toBeNull();
    expect(recoverAddress(digest, parsed!).toLowerCase()).toBe(ADDRESS_ONE.toLowerCase());
    expect(verifySignature(digest, encoded, ADDRESS_ONE)).toBe(true);
  });

  test('a different private key produces a different signature and address', () => {
    const digest = keccak256(utf8ToBytes('same digest'));
    const sig1 = signatureToHex(signHash(digest, KEY_ONE));
    const sig2 = signatureToHex(signHash(digest, TEST_PAYER_PRIVATE_KEY));
    expect(sig1).not.toBe(sig2);
    expect(verifySignature(digest, sig1, TEST_PAYER_ADDRESS)).toBe(false);
    expect(verifySignature(digest, sig2, TEST_PAYER_ADDRESS)).toBe(true);
  });

  test('tampered digest or malformed signature does not verify', () => {
    const digest = keccak256(utf8ToBytes('original'));
    const signature = signatureToHex(signHash(digest, KEY_ONE));
    const tampered = new Uint8Array(digest);
    tampered[0] ^= 0x01;
    expect(recoverAddress(tampered, parseSignatureHex(signature)!)).not.toBe(ADDRESS_ONE.toLowerCase());
    expect(verifySignature(tampered, signature, ADDRESS_ONE)).toBe(false);
    expect(verifySignature(digest, '0x1234', ADDRESS_ONE)).toBe(false);
    expect(parseSignatureHex('0x' + '00'.repeat(65))).toBeNull();
    expect(parseSignatureHex('not-hex')).toBeNull();
  });
});

describe('EIP-712', () => {
  const transferMessage = {
    from: ADDRESS_ONE,
    to: MOCK_PAYEE_ADDRESS,
    value: '1000',
    validAfter: '0',
    validBefore: '2000000000',
    nonce: `0x${'11'.repeat(32)}`,
  };

  test('domain separator matches the canonical EIP-712 example', () => {
    expect(
      domainSeparatorHex({
        name: 'Ether Mail',
        version: '1',
        chainId: 1,
        verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC',
      }),
    ).toBe('0xf2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f');
  });

  test('TransferWithAuthorization type hash matches the EIP-3009 definition', () => {
    expect(bytesToHex(TRANSFER_WITH_AUTHORIZATION_TYPEHASH)).toBe(
      '0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267',
    );
    expect(EIP712_TRANSFER_TYPES.map((entry) => entry.name)).toEqual([
      'from',
      'to',
      'value',
      'validAfter',
      'validBefore',
      'nonce',
    ]);
  });

  test('digest changes when verifyingContract changes from asset to payTo', () => {
    const assetDomain = {
      name: 'pieUSD',
      version: '1',
      chainId: 2368,
      verifyingContract: PIEUSD,
    };
    const wrongDomain = { ...assetDomain, verifyingContract: MOCK_PAYEE_ADDRESS };
    const digest = digestToHex(digestTransferWithAuthorization(assetDomain, transferMessage));
    const wrongDigest = digestToHex(digestTransferWithAuthorization(wrongDomain, transferMessage));
    expect(digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(digest).not.toBe(wrongDigest);
    expect(bytesToHex(hashDomain(assetDomain))).not.toBe(bytesToHex(hashDomain(wrongDomain)));
  });

  test('signing the digest binds the signature to the asset domain, not payTo', () => {
    const domain = {
      name: 'pieUSD',
      version: '1',
      chainId: 2368,
      verifyingContract: PIEUSD,
    };
    const digest = digestTransferWithAuthorization(domain, transferMessage);
    const signature = signatureToHex(signHash(digest, KEY_ONE));
    expect(recoverAddress(digest, parseSignatureHex(signature)!).toLowerCase()).toBe(
      ADDRESS_ONE.toLowerCase(),
    );
    const wrongDigest = digestTransferWithAuthorization(
      { ...domain, verifyingContract: MOCK_PAYEE_ADDRESS },
      transferMessage,
    );
    expect(recoverAddress(wrongDigest, parseSignatureHex(signature)!).toLowerCase()).not.toBe(
      ADDRESS_ONE.toLowerCase(),
    );
  });
});
