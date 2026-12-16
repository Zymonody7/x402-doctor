import { DEFAULT_CONFIG, type DoctorConfig, resolveChain } from './config.ts';
import {
  EIP712_TRANSFER_TYPES,
  digestTransferWithAuthorization,
  type Eip712Domain,
  type TransferWithAuthorizationMessage,
} from './crypto/eip712.ts';
import { keccak256 } from './crypto/keccak.ts';
import {
  parseSignatureHex,
  privateKeyToAddress,
  recoverAddress,
  signHash,
  signatureToHex,
} from './crypto/secp256k1.ts';
import { TEST_PAYER_ADDRESS, TEST_PAYER_PRIVATE_KEY } from './test-keys.ts';
import { ADDRESS_RE, isZeroAddress, toChecksumAddress } from './util/address.ts';
import { decodeBase64Utf8, encodeBase64Utf8 } from './util/base64.ts';
import { bytesToHex, utf8ToBytes } from './util/hex.ts';
import type { ProtocolVersion } from './parser.ts';

export type PaymentErrorCode =
  | 'UNSUPPORTED_VERSION'
  | 'UNSUPPORTED_SCHEME'
  | 'UNSUPPORTED_NETWORK'
  | 'INVALID_ASSET'
  | 'INVALID_PAY_TO'
  | 'MISSING_EXTRA'
  | 'INVALID_AMOUNT'
  | 'INVALID_TIMEOUT'
  | 'INVALID_SIGNER'
  | 'INVALID_NONCE'
  | 'INVALID_SIGNATURE';

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;

  constructor(code: PaymentErrorCode, message: string) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
  }
}

export interface SignTypedDataParams {
  domain: Eip712Domain;
  primaryType: 'TransferWithAuthorization';
  types: typeof EIP712_TRANSFER_TYPES;
  message: TransferWithAuthorizationMessage;
}

/** Injectable signer. The bundled deterministic signer is for TEST-ONLY use. */
export interface X402Signer {
  readonly address: string;
  signTypedData(params: SignTypedDataParams): Promise<string> | string;
}

export interface PaymentAuthorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

export interface PaymentPayload {
  x402Version: 1 | 2;
  accepted?: Record<string, unknown>;
  resource?: unknown;
  scheme?: string;
  network?: string;
  payload: {
    signature: string;
    authorization: PaymentAuthorization;
  };
  [key: string]: unknown;
}

export function createPrivateKeySigner(privateKeyHex: string): X402Signer {
  const address = toChecksumAddress(privateKeyToAddress(privateKeyHex));
  return {
    address,
    signTypedData(params: SignTypedDataParams): string {
      const digest = digestTransferWithAuthorization(params.domain, params.message);
      return signatureToHex(signHash(digest, privateKeyHex));
    },
  };
}

/** Deterministic PUBLIC TEST signer. Never fund this address on-chain. */
export function createTestSigner(): X402Signer {
  return createPrivateKeySigner(TEST_PAYER_PRIVATE_KEY);
}

export interface GeneratePaymentOptions {
  version: ProtocolVersion;
  /** Raw accepts[] option from the challenge. */
  accept: Record<string, unknown>;
  config?: DoctorConfig;
  signer?: X402Signer;
  /** Unix seconds; defaults to the current clock. */
  nowSeconds?: number;
  validForSeconds?: number;
  nonce?: string;
  resource?: unknown;
}

export interface GeneratedPayment {
  payload: PaymentPayload;
  base64: string;
  headerName: 'PAYMENT-SIGNATURE' | 'X-Payment';
  network: string;
  chainId: number;
  payer: string;
  nonce: string;
  digest: string;
  signature: string;
  authorization: PaymentAuthorization;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Build and sign an x402 EIP-3009 payment for one challenge option, entirely
 * offline. No RPC, no broadcast, no chain state is touched.
 */
export async function generatePayment(
  options: GeneratePaymentOptions,
): Promise<GeneratedPayment> {
  const config = options.config ?? DEFAULT_CONFIG;
  const { version, accept } = options;

  if (version !== 1 && version !== 2) {
    throw new PaymentError('UNSUPPORTED_VERSION', `unsupported x402 version ${String(version)}`);
  }
  if (!isPlainObject(accept)) {
    throw new PaymentError('INVALID_AMOUNT', 'accept option must be an object');
  }

  const scheme = asString(accept.scheme);
  if (scheme !== 'exact') {
    throw new PaymentError(
      'UNSUPPORTED_SCHEME',
      `offline test signing supports scheme "exact", got ${JSON.stringify(accept.scheme)}`,
    );
  }

  const network = asString(accept.network);
  if (!network) {
    throw new PaymentError('UNSUPPORTED_NETWORK', 'accept.network must be a string');
  }
  const chain = resolveChain(network, version, config);
  if (!chain) {
    throw new PaymentError(
      'UNSUPPORTED_NETWORK',
      `network ${JSON.stringify(network)} is not a configured Kite network for x402 v${version}`,
    );
  }

  const asset = asString(accept.asset);
  if (!asset || !ADDRESS_RE.test(asset)) {
    throw new PaymentError('INVALID_ASSET', 'accept.asset must be a 20-byte EVM address');
  }

  const payTo = asString(accept.payTo);
  if (!payTo || !ADDRESS_RE.test(payTo) || isZeroAddress(payTo)) {
    throw new PaymentError('INVALID_PAY_TO', 'accept.payTo must be a non-zero 20-byte EVM address');
  }

  const extra = accept.extra;
  if (
    !isPlainObject(extra) ||
    typeof extra.name !== 'string' ||
    extra.name.trim() === '' ||
    typeof extra.version !== 'string' ||
    extra.version.trim() === ''
  ) {
    throw new PaymentError(
      'MISSING_EXTRA',
      'accept.extra.name and accept.extra.version are required for the EIP-712 domain',
    );
  }
  const domainName = extra.name;
  const domainVersion = extra.version;

  const amountRaw = version === 1 ? accept.maxAmountRequired : accept.amount;
  if (typeof amountRaw !== 'string' || !/^[1-9][0-9]*$/.test(amountRaw)) {
    throw new PaymentError(
      'INVALID_AMOUNT',
      `accept.${version === 1 ? 'maxAmountRequired' : 'amount'} must be a positive integer string`,
    );
  }
  if (BigInt(amountRaw) >= 1n << 256n) {
    throw new PaymentError('INVALID_AMOUNT', 'amount exceeds uint256');
  }

  let validFor = options.validForSeconds;
  if (validFor === undefined) {
    const advertised = accept.maxTimeoutSeconds;
    validFor =
      typeof advertised === 'number' &&
      Number.isInteger(advertised) &&
      advertised >= 1 &&
      advertised <= config.timeoutSeconds.max
        ? advertised
        : config.timeoutSeconds.max;
  }
  if (!Number.isInteger(validFor) || validFor < 1) {
    throw new PaymentError('INVALID_TIMEOUT', 'validForSeconds must be a positive integer');
  }

  const signer = options.signer ?? createTestSigner();
  if (!ADDRESS_RE.test(signer.address)) {
    throw new PaymentError('INVALID_SIGNER', 'signer.address must be a 20-byte EVM address');
  }

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(nowSeconds) || nowSeconds < 0) {
    throw new PaymentError('INVALID_TIMEOUT', 'nowSeconds must be a non-negative integer');
  }

  const validAfter = '0';
  const validBefore = String(nowSeconds + validFor);

  let nonce = options.nonce;
  if (nonce !== undefined) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
      throw new PaymentError('INVALID_NONCE', 'nonce must be a 32-byte 0x-prefixed hex string');
    }
  } else {
    // Deterministic nonce derived from the public test inputs. A production
    // signer should use fresh randomness; this is a reproducible fixture.
    const seed = [
      'x402-doctor-test-nonce',
      signer.address.toLowerCase(),
      network.toLowerCase(),
      asset.toLowerCase(),
      payTo.toLowerCase(),
      amountRaw,
      validBefore,
    ].join('|');
    nonce = bytesToHex(keccak256(utf8ToBytes(seed)));
  }

  const authorization: PaymentAuthorization = {
    from: signer.address,
    to: payTo,
    value: amountRaw,
    validAfter,
    validBefore,
    nonce,
  };

  const domain: Eip712Domain = {
    name: domainName,
    version: domainVersion,
    chainId: chain.chainId,
    // EIP-3009 signatures bind to the token contract, never to payTo.
    verifyingContract: asset,
  };

  const message: TransferWithAuthorizationMessage = {
    from: authorization.from,
    to: authorization.to,
    value: authorization.value,
    validAfter: authorization.validAfter,
    validBefore: authorization.validBefore,
    nonce: authorization.nonce,
  };

  const signature = await signer.signTypedData({
    domain,
    primaryType: 'TransferWithAuthorization',
    types: EIP712_TRANSFER_TYPES,
    message,
  });

  const parsedSignature = parseSignatureHex(signature);
  if (!parsedSignature) {
    throw new PaymentError('INVALID_SIGNATURE', 'signer returned a malformed 65-byte signature');
  }
  const digest = digestTransferWithAuthorization(domain, message);
  const recovered = recoverAddress(digest, parsedSignature);
  if (!recovered || recovered.toLowerCase() !== signer.address.toLowerCase()) {
    throw new PaymentError(
      'INVALID_SIGNATURE',
      'signer signature does not recover to signer.address for this EIP-712 domain',
    );
  }

  const payload: PaymentPayload =
    version === 2
      ? {
          x402Version: 2,
          ...(options.resource !== undefined ? { resource: options.resource } : {}),
          accepted: { ...accept },
          payload: { signature, authorization },
        }
      : {
          x402Version: 1,
          scheme,
          network,
          payload: { signature, authorization },
        };

  return {
    payload,
    base64: encodeBase64Utf8(JSON.stringify(payload)),
    headerName: version === 1 ? 'X-Payment' : 'PAYMENT-SIGNATURE',
    network,
    chainId: chain.chainId,
    payer: signer.address,
    nonce,
    digest: bytesToHex(digest),
    signature,
    authorization,
  };
}

export type DecodePaymentResult =
  | { ok: true; payload: PaymentPayload; x402Version: 1 | 2 }
  | {
      ok: false;
      code: 'BASE64_INVALID' | 'UTF8_INVALID' | 'JSON_INVALID' | 'INVALID_PAYLOAD';
      message: string;
    };

function isAuthorizationShape(value: unknown): value is PaymentAuthorization {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.from === 'string' &&
    typeof value.to === 'string' &&
    typeof value.value === 'string' &&
    typeof value.validAfter === 'string' &&
    typeof value.validBefore === 'string' &&
    typeof value.nonce === 'string'
  );
}

/** Decode a `PAYMENT-SIGNATURE` / `X-Payment` header value and check its envelope. */
export function decodePaymentPayload(headerValue: string): DecodePaymentResult {
  const decoded = decodeBase64Utf8(headerValue);
  if (!decoded.ok) {
    return {
      ok: false,
      code: decoded.code === 'UTF8_INVALID' ? 'UTF8_INVALID' : 'BASE64_INVALID',
      message: decoded.message,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded.text);
  } catch (error) {
    return {
      ok: false,
      code: 'JSON_INVALID',
      message: `payment payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, code: 'INVALID_PAYLOAD', message: 'payment payload must be a JSON object' };
  }
  const version = parsed.x402Version;
  if (version !== 1 && version !== 2) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'payment payload x402Version must be 1 or 2',
    };
  }
  const inner = parsed.payload;
  if (
    !isPlainObject(inner) ||
    typeof inner.signature !== 'string' ||
    !isAuthorizationShape(inner.authorization)
  ) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'payment payload must contain payload.signature and payload.authorization',
    };
  }
  return { ok: true, payload: parsed as PaymentPayload, x402Version: version };
}

/**
 * Extract high-entropy strings from a payment credential that must never be
 * reflected in a response or logged upstream. Used for echo detection.
 */
export function extractCredentialFingerprints(headerValue: string): string[] {
  const fingerprints = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length < 16) return;
    fingerprints.add(trimmed);
    if (trimmed.startsWith('0x') && trimmed.length - 2 >= 16) {
      fingerprints.add(trimmed.slice(2));
    }
  };

  add(headerValue);
  const decoded = decodeBase64Utf8(headerValue);
  if (!decoded.ok) return [...fingerprints];
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded.text);
  } catch {
    return [...fingerprints];
  }
  if (!isPlainObject(parsed)) return [...fingerprints];

  add(parsed.signature);
  const inner = parsed.payload;
  if (isPlainObject(inner)) {
    add(inner.signature);
    const auth = inner.authorization;
    if (isPlainObject(auth)) {
      add(auth.signature);
      add(auth.nonce);
    }
  }
  // Tolerate the flattened legacy shape some clients used.
  const flatAuth = parsed.authorization;
  if (isPlainObject(flatAuth)) {
    add(flatAuth.signature);
    add(flatAuth.nonce);
  }
  return [...fingerprints];
}

export function defaultTestPayerAddress(): string {
  return TEST_PAYER_ADDRESS;
}
