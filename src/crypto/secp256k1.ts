import { createHmac } from 'node:crypto';
import { keccak256 } from './keccak.ts';
import { bigIntToBytes32, bytesToBigInt, bytesToHex, concatBytes, hexToBytes } from '../util/hex.ts';

/**
 * Minimal secp256k1 ECDSA with RFC 6979 deterministic nonces, low-S
 * normalization and public-key recovery. Used only to make the offline test
 * signer / mock facilitator real cryptographic fixtures (not a wallet).
 */

export const SECP256K1_P =
  0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const HALF_N = SECP256K1_N >> 1n;

export interface AffinePoint {
  x: bigint;
  y: bigint;
}

interface JacobianPoint {
  x: bigint;
  y: bigint;
  z: bigint;
}

export interface EcdsaSignature {
  r: bigint;
  s: bigint;
  /** Recovery id + 27 (27..30, with 27/28 for almost all secp256k1 signatures). */
  v: number;
}

const INFINITY: JacobianPoint = { x: 0n, y: 1n, z: 0n };
const GENERATOR_J: JacobianPoint = { x: GX, y: GY, z: 1n };

function mod(value: bigint, modulus: bigint): bigint {
  const result = value % modulus;
  return result >= 0n ? result : result + modulus;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let b = mod(base, modulus);
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    e >>= 1n;
    b = (b * b) % modulus;
  }
  return result;
}

function jacDouble(point: JacobianPoint): JacobianPoint {
  if (point.z === 0n || point.y === 0n) return INFINITY;
  const y2 = mod(point.y * point.y, SECP256K1_P);
  const s = mod(4n * point.x * y2, SECP256K1_P);
  const m = mod(3n * point.x * point.x, SECP256K1_P);
  const x3 = mod(m * m - 2n * s, SECP256K1_P);
  const y4 = mod(y2 * y2, SECP256K1_P);
  const y3 = mod(m * (s - x3) - 8n * y4, SECP256K1_P);
  const z3 = mod(2n * point.y * point.z, SECP256K1_P);
  return { x: x3, y: y3, z: z3 };
}

function jacAdd(left: JacobianPoint, right: JacobianPoint): JacobianPoint {
  if (left.z === 0n) return right;
  if (right.z === 0n) return left;

  const z1z1 = mod(left.z * left.z, SECP256K1_P);
  const z2z2 = mod(right.z * right.z, SECP256K1_P);
  const u1 = mod(left.x * z2z2, SECP256K1_P);
  const u2 = mod(right.x * z1z1, SECP256K1_P);
  const s1 = mod(left.y * right.z * z2z2, SECP256K1_P);
  const s2 = mod(right.y * left.z * z1z1, SECP256K1_P);

  if (u1 === u2) {
    if (s1 !== s2) return INFINITY;
    return jacDouble(left);
  }

  const h = mod(u2 - u1, SECP256K1_P);
  const r = mod(s2 - s1, SECP256K1_P);
  const hh = mod(h * h, SECP256K1_P);
  const hhh = mod(h * hh, SECP256K1_P);
  const v = mod(u1 * hh, SECP256K1_P);
  const x3 = mod(r * r - hhh - 2n * v, SECP256K1_P);
  const y3 = mod(r * (v - x3) - s1 * hhh, SECP256K1_P);
  const z3 = mod(left.z * right.z * h, SECP256K1_P);
  return { x: x3, y: y3, z: z3 };
}

function jacScalarMult(scalar: bigint, point: JacobianPoint): JacobianPoint {
  if (scalar <= 0n || point.z === 0n) return INFINITY;
  let result = INFINITY;
  let addend = point;
  let k = scalar;
  while (k > 0n) {
    if (k & 1n) result = jacAdd(result, addend);
    addend = jacDouble(addend);
    k >>= 1n;
  }
  return result;
}

function jacToAffine(point: JacobianPoint): AffinePoint | null {
  if (point.z === 0n) return null;
  const zInv = modPow(point.z, SECP256K1_P - 2n, SECP256K1_P);
  const zInv2 = mod(zInv * zInv, SECP256K1_P);
  const zInv3 = mod(zInv2 * zInv, SECP256K1_P);
  return {
    x: mod(point.x * zInv2, SECP256K1_P),
    y: mod(point.y * zInv3, SECP256K1_P),
  };
}

function scalarMultAffine(scalar: bigint, point: AffinePoint): AffinePoint | null {
  return jacToAffine(
    jacScalarMult(scalar, { x: point.x, y: point.y, z: 1n }),
  );
}

function parsePrivateKey(privateKey: string | Uint8Array | bigint): bigint {
  let value: bigint;
  if (typeof privateKey === 'bigint') {
    value = privateKey;
  } else if (typeof privateKey === 'string') {
    if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
      throw new Error('Private key must be 32 bytes of 0x-prefixed hex');
    }
    value = BigInt(privateKey);
  } else if (privateKey instanceof Uint8Array) {
    if (privateKey.length !== 32) throw new Error('Private key must be 32 bytes');
    value = bytesToBigInt(privateKey);
  } else {
    throw new Error('Unsupported private key input');
  }
  if (value <= 0n || value >= SECP256K1_N) {
    throw new Error('Private key is outside the secp256k1 scalar range');
  }
  return value;
}

export function publicKeyFromPrivateKey(privateKey: string | Uint8Array | bigint): Uint8Array {
  const d = parsePrivateKey(privateKey);
  const point = jacToAffine(jacScalarMult(d, GENERATOR_J));
  if (!point) throw new Error('Could not derive public key');
  const output = new Uint8Array(65);
  output[0] = 0x04;
  output.set(bigIntToBytes32(point.x), 1);
  output.set(bigIntToBytes32(point.y), 33);
  return output;
}

export function publicKeyToAddress(publicKey: Uint8Array): string {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new Error('Expected an uncompressed 65-byte secp256k1 public key');
  }
  return bytesToHex(keccak256(publicKey.slice(1)).slice(12));
}

export function privateKeyToAddress(privateKey: string | Uint8Array | bigint): string {
  return publicKeyToAddress(publicKeyFromPrivateKey(privateKey));
}

function hmacSha256(key: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  const hmac = createHmac('sha256', Buffer.from(key));
  for (const part of parts) hmac.update(Buffer.from(part));
  return Uint8Array.from(hmac.digest());
}

/**
 * RFC 6979 deterministic ECDSA over a 32-byte digest. Returns low-S signatures
 * with an Ethereum-style recovery id (27/28, or rarely 29/30).
 */
export function signHash(
  hash: Uint8Array,
  privateKey: string | Uint8Array | bigint,
): EcdsaSignature {
  if (hash.length !== 32) throw new Error('ECDSA digest must be 32 bytes');
  const d = parsePrivateKey(privateKey);
  const z = bytesToBigInt(hash);
  const x = bigIntToBytes32(d);
  const h1 = bigIntToBytes32(z % SECP256K1_N);

  let v = new Uint8Array(32).fill(0x01);
  let k = new Uint8Array(32).fill(0x00);
  k = hmacSha256(k, v, new Uint8Array([0x00]), x, h1);
  v = hmacSha256(k, v);
  k = hmacSha256(k, v, new Uint8Array([0x01]), x, h1);
  v = hmacSha256(k, v);

  for (;;) {
    v = hmacSha256(k, v);
    const candidate = bytesToBigInt(v);
    if (candidate >= 1n && candidate < SECP256K1_N) {
      const point = jacToAffine(jacScalarMult(candidate, GENERATOR_J));
      if (point) {
        const r = point.x % SECP256K1_N;
        if (r !== 0n) {
          const s = mod(
            modPow(candidate, SECP256K1_N - 2n, SECP256K1_N) *
              mod(z + r * d, SECP256K1_N),
            SECP256K1_N,
          );
          if (s !== 0n) {
            let recoveryId = Number(point.y & 1n) | (point.x >= SECP256K1_N ? 2 : 0);
            let normalizedS = s;
            if (normalizedS > HALF_N) {
              normalizedS = SECP256K1_N - normalizedS;
              recoveryId ^= 1;
            }
            return { r, s: normalizedS, v: recoveryId + 27 };
          }
        }
      }
    }
    k = hmacSha256(k, v, new Uint8Array([0x00]));
    v = hmacSha256(k, v);
  }
}

export function signatureToHex(signature: EcdsaSignature): string {
  if (
    signature.r <= 0n ||
    signature.r >= SECP256K1_N ||
    signature.s <= 0n ||
    signature.s >= SECP256K1_N
  ) {
    throw new Error('Signature r/s out of range');
  }
  if (!Number.isInteger(signature.v) || signature.v < 27 || signature.v > 30) {
    throw new Error('Signature v must be 27..30');
  }
  const bytes = new Uint8Array(65);
  bytes.set(bigIntToBytes32(signature.r), 0);
  bytes.set(bigIntToBytes32(signature.s), 32);
  bytes[64] = signature.v;
  return bytesToHex(bytes);
}

export function parseSignatureHex(signatureHex: string): EcdsaSignature | null {
  if (typeof signatureHex !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signatureHex)) {
    return null;
  }
  const bytes = hexToBytes(signatureHex);
  const r = bytesToBigInt(bytes.slice(0, 32));
  const s = bytesToBigInt(bytes.slice(32, 64));
  let v = bytes[64];
  if (v === 0 || v === 1) v += 27;
  if (v < 27 || v > 30) return null;
  if (r <= 0n || r >= SECP256K1_N || s <= 0n || s >= SECP256K1_N) return null;
  return { r, s, v };
}

/**
 * Recover the signer public key from a digest and ECDSA signature. Returns
 * null for malformed or unrecoverable signatures.
 */
export function recoverPublicKey(
  hash: Uint8Array,
  signature: EcdsaSignature,
): AffinePoint | null {
  if (hash.length !== 32) return null;
  const { r, s } = signature;
  if (r <= 0n || r >= SECP256K1_N || s <= 0n || s >= SECP256K1_N) return null;
  const recoveryId = signature.v >= 27 ? signature.v - 27 : signature.v;
  if (recoveryId < 0 || recoveryId > 3) return null;

  const x = r + (recoveryId >= 2 ? SECP256K1_N : 0n);
  if (x >= SECP256K1_P) return null;
  const alpha = mod(x * x * x + 7n, SECP256K1_P);
  const beta = modPow(alpha, (SECP256K1_P + 1n) / 4n, SECP256K1_P);
  if (mod(beta * beta, SECP256K1_P) !== alpha) return null;
  let y = beta;
  if ((y & 1n) !== BigInt(recoveryId & 1)) y = SECP256K1_P - y;

  const rPoint: JacobianPoint = { x, y, z: 1n };
  const z = mod(bytesToBigInt(hash), SECP256K1_N);
  const rInv = modPow(r, SECP256K1_N - 2n, SECP256K1_N);

  const sR = jacScalarMult(s, rPoint);
  const negativeZG = jacScalarMult(mod(SECP256K1_N - z, SECP256K1_N), GENERATOR_J);
  const sum = jacAdd(sR, negativeZG);
  if (sum.z === 0n) return null;
  const q = jacToAffine(jacScalarMult(rInv, sum));
  if (!q) return null;

  // Sanity: recovered point must lie on the curve.
  if (mod(q.y * q.y, SECP256K1_P) !== mod(q.x * q.x * q.x + 7n, SECP256K1_P)) {
    return null;
  }
  return q;
}

export function recoverAddress(hash: Uint8Array, signature: EcdsaSignature): string | null {
  const publicKey = recoverPublicKey(hash, signature);
  if (!publicKey) return null;
  const uncompressed = concatBytes(
    new Uint8Array([0x04]),
    bigIntToBytes32(publicKey.x),
    bigIntToBytes32(publicKey.y),
  );
  return publicKeyToAddress(uncompressed);
}

export function verifySignature(
  hash: Uint8Array,
  signatureHex: string,
  expectedAddress: string,
): boolean {
  const signature = parseSignatureHex(signatureHex);
  if (!signature) return false;
  const recovered = recoverAddress(hash, signature);
  return recovered !== null && recovered.toLowerCase() === expectedAddress.toLowerCase();
}
