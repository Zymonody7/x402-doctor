import { DEFAULT_CONFIG, type DoctorConfig, isKiteNetwork, resolveChain } from './config.ts';
import { digestTransferWithAuthorization, type Eip712Domain } from './crypto/eip712.ts';
import { keccak256 } from './crypto/keccak.ts';
import { parseSignatureHex, recoverAddress } from './crypto/secp256k1.ts';
import { ADDRESS_RE, isZeroAddress, sameAddress } from './util/address.ts';
import { bytesToHex, utf8ToBytes } from './util/hex.ts';

/**
 * Pure verification logic used by the LOCAL MOCK facilitator. It performs real
 * EIP-3009 / EIP-712 signature recovery and time-window / replay checks, but it
 * never talks to an RPC or broadcasts a transaction.
 */

export interface ExactPaymentVerification {
  valid: boolean;
  reason: string | null;
  payer: string | null;
  network: string | null;
  nonce: string | null;
  /** Stable replay key `${network}|${fromLowerCase}|${nonceLowerCase}`. */
  replayKey: string | null;
}

export interface VerifyOptions {
  config?: DoctorConfig;
  nowSeconds?: number;
  settledNonces?: ReadonlyMap<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(reason: string, partial: Partial<ExactPaymentVerification> = {}): ExactPaymentVerification {
  return {
    valid: false,
    reason,
    payer: partial.payer ?? null,
    network: partial.network ?? null,
    nonce: partial.nonce ?? null,
    replayKey: partial.replayKey ?? null,
  };
}

function parseUintString(
  value: unknown,
  options: { allowNumber?: boolean } = {},
): bigint | null {
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  if (options.allowNumber && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  return null;
}

export function replayKeyFor(network: string, from: string, nonce: string): string {
  return `${network.toLowerCase()}|${from.toLowerCase()}|${nonce.toLowerCase()}`;
}

/**
 * Validate, in order: requirements, payload envelope, authorization fields,
 * EIP-712 signature recovery against `from`, validity window, and replay.
 */
export function verifyExactEvmPayment(
  paymentPayload: unknown,
  requirements: unknown,
  options: VerifyOptions = {},
): ExactPaymentVerification {
  const config = options.config ?? DEFAULT_CONFIG;
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (!isPlainObject(requirements)) return invalid('invalid_requirements');
  const requirementNetwork = typeof requirements.network === 'string' ? requirements.network : null;

  if (requirements.scheme !== 'exact') return invalid('unsupported_scheme', { network: requirementNetwork });
  if (!requirementNetwork || !isKiteNetwork(requirementNetwork)) {
    return invalid('unsupported_network', { network: requirementNetwork });
  }
  const chain = resolveChain(requirementNetwork, 2, config);
  if (!chain) return invalid('unsupported_network', { network: requirementNetwork });

  if (typeof requirements.asset !== 'string' || !ADDRESS_RE.test(requirements.asset)) {
    return invalid('invalid_requirements_asset', { network: chain.network });
  }
  if (!sameAddress(requirements.asset, chain.asset)) {
    return invalid('unsupported_asset', { network: chain.network });
  }
  if (
    typeof requirements.payTo !== 'string' ||
    !ADDRESS_RE.test(requirements.payTo) ||
    isZeroAddress(requirements.payTo)
  ) {
    return invalid('invalid_requirements_pay_to', { network: chain.network });
  }
  const requiredAmount = parseUintString(requirements.amount);
  if (requiredAmount === null || requiredAmount <= 0n || requiredAmount >= 1n << 256n) {
    return invalid('invalid_requirements_amount', { network: chain.network });
  }
  const extra = requirements.extra;
  if (
    !isPlainObject(extra) ||
    typeof extra.name !== 'string' ||
    extra.name.length === 0 ||
    typeof extra.version !== 'string' ||
    extra.version.length === 0
  ) {
    return invalid('invalid_requirements_extra', { network: chain.network });
  }

  if (!isPlainObject(paymentPayload)) return invalid('invalid_payment_payload', { network: chain.network });
  if (paymentPayload.x402Version !== 2) {
    return invalid('unsupported_payment_version', { network: chain.network });
  }

  const accepted = paymentPayload.accepted;
  if (!isPlainObject(accepted)) return invalid('missing_accepted', { network: chain.network });
  if (
    accepted.scheme !== requirements.scheme ||
    accepted.network !== requirements.network ||
    typeof accepted.asset !== 'string' ||
    !sameAddress(accepted.asset, requirements.asset) ||
    accepted.amount !== requirements.amount ||
    typeof accepted.payTo !== 'string' ||
    !sameAddress(accepted.payTo, requirements.payTo as string)
  ) {
    return invalid('accepted_mismatch', { network: chain.network });
  }
  const acceptedExtra = accepted.extra;
  if (
    !isPlainObject(acceptedExtra) ||
    acceptedExtra.name !== extra.name ||
    acceptedExtra.version !== extra.version
  ) {
    return invalid('accepted_extra_mismatch', { network: chain.network });
  }

  const inner = paymentPayload.payload;
  if (!isPlainObject(inner)) return invalid('invalid_payment_payload', { network: chain.network });
  const signatureHex = inner.signature;
  const signature = typeof signatureHex === 'string' ? parseSignatureHex(signatureHex) : null;
  if (typeof signatureHex !== 'string' || !signature) {
    return invalid('invalid_signature_format', { network: chain.network });
  }

  const authorization = inner.authorization;
  if (!isPlainObject(authorization)) {
    return invalid('invalid_authorization', { network: chain.network });
  }
  const from = authorization.from;
  const to = authorization.to;
  if (typeof from !== 'string' || !ADDRESS_RE.test(from) || isZeroAddress(from)) {
    return invalid('invalid_authorization_from', { network: chain.network });
  }
  if (typeof to !== 'string' || !ADDRESS_RE.test(to) || isZeroAddress(to)) {
    return invalid('invalid_authorization_to', { network: chain.network });
  }
  if (!sameAddress(to, requirements.payTo)) {
    return invalid('authorization_to_mismatch', { network: chain.network, payer: from });
  }

  const value = parseUintString(authorization.value, { allowNumber: true });
  if (value === null || value >= 1n << 256n) {
    return invalid('invalid_authorization_value', { network: chain.network, payer: from });
  }
  if (value !== requiredAmount) {
    return invalid('authorization_value_mismatch', { network: chain.network, payer: from });
  }

  const validAfter = parseUintString(authorization.validAfter, { allowNumber: true });
  const validBefore = parseUintString(authorization.validBefore, { allowNumber: true });
  if (validAfter === null || validBefore === null || validBefore >= 1n << 256n) {
    return invalid('invalid_authorization_window', { network: chain.network, payer: from });
  }
  const now = BigInt(nowSeconds);
  if (validAfter > now) {
    return invalid('authorization_not_yet_valid', { network: chain.network, payer: from });
  }
  if (validBefore <= now) {
    return invalid('authorization_expired', { network: chain.network, payer: from });
  }
  if (validBefore <= validAfter) {
    return invalid('invalid_authorization_window', { network: chain.network, payer: from });
  }

  const nonce = authorization.nonce;
  if (typeof nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
    return invalid('invalid_nonce', { network: chain.network, payer: from });
  }

  const replayKey = replayKeyFor(chain.network, from, nonce);
  if (options.settledNonces?.has(replayKey)) {
    return invalid('nonce_already_used', {
      network: chain.network,
      payer: from,
      nonce,
      replayKey,
    });
  }

  const domain: Eip712Domain = {
    name: extra.name,
    version: extra.version,
    chainId: chain.chainId,
    verifyingContract: requirements.asset as string,
  };

  let digest: Uint8Array;
  try {
    digest = digestTransferWithAuthorization(domain, {
      from,
      to,
      value: value.toString(),
      validAfter: validAfter.toString(),
      validBefore: validBefore.toString(),
      nonce,
    });
  } catch {
    return invalid('eip712_encoding_error', { network: chain.network, payer: from });
  }

  const recovered = recoverAddress(digest, signature);
  if (!recovered || !sameAddress(recovered, from)) {
    return invalid('invalid_signature', { network: chain.network, payer: from });
  }

  return {
    valid: true,
    reason: null,
    payer: from,
    network: chain.network,
    nonce,
    replayKey,
  };
}

/**
 * Verify an x402 v1 `X-Payment` payload:
 *   { x402Version: 1, scheme, network: <short alias>, payload: { signature, authorization } }
 *
 * v1 payloads carry no `accepted` object, so this adapter maps the v1 envelope
 * onto the v2 shape and reuses `verifyExactEvmPayment` for all real checks
 * (requirements, EIP-712 recovery, authorization window, replay).
 *
 * `requirements` MUST be the v2-equivalent requirement: CAIP-2 `network` and
 * `amount` (not a v1 short network name / `maxAmountRequired`). The v1 network
 * alias is resolved through `config.v1Aliases` and must match `requirements.network`.
 */
export function verifyExactEvmPaymentV1(
  paymentPayload: unknown,
  requirements: unknown,
  options: VerifyOptions = {},
): ExactPaymentVerification {
  const config = options.config ?? DEFAULT_CONFIG;
  if (!isPlainObject(requirements)) return invalid('invalid_requirements');
  if (!isPlainObject(paymentPayload)) return invalid('invalid_payment_payload');
  if (paymentPayload.x402Version !== 1) {
    return invalid('unsupported_payment_version');
  }

  const rawScheme = paymentPayload.scheme;
  const rawNetwork = paymentPayload.network;
  const payloadChain =
    typeof rawNetwork === 'string' ? resolveChain(rawNetwork, 1, config) : undefined;

  const adaptedPayload = {
    x402Version: 2,
    accepted: {
      scheme: typeof rawScheme === 'string' ? rawScheme : null,
      network: payloadChain?.network ?? null,
      asset: requirements.asset,
      amount: requirements.amount,
      payTo: requirements.payTo,
      extra: requirements.extra,
    },
    payload: paymentPayload.payload,
  };

  return verifyExactEvmPayment(adaptedPayload, requirements, options);
}

/** Synthetic, deterministic, non-broadcast transaction id for local mock settlement. */
export function mockTransactionHash(
  network: string,
  payer: string,
  nonce: string,
): string {
  return bytesToHex(
    keccak256(utf8ToBytes(`x402-doctor-mock-settlement|${network}|${payer.toLowerCase()}|${nonce.toLowerCase()}`)),
  );
}
