export type Base64DecodeResult =
  | { ok: true; text: string; bytes: Uint8Array }
  | { ok: false; code: 'BASE64_INVALID' | 'UTF8_INVALID'; message: string };

/**
 * Strictly decode a base64 (or base64url, optionally unpadded) UTF-8 value.
 * The input is re-encoded and compared with the decoded bytes so non-canonical
 * trailing bits, stray characters and malformed padding are rejected rather
 * than silently accepted by a lenient decoder.
 */
export function decodeBase64Utf8(input: string): Base64DecodeResult {
  if (typeof input !== 'string') {
    return { ok: false, code: 'BASE64_INVALID', message: 'base64 value must be a string' };
  }
  const value = input.trim();
  if (value.length === 0) {
    return { ok: false, code: 'BASE64_INVALID', message: 'base64 value is empty' };
  }
  if (/\s/.test(value)) {
    return { ok: false, code: 'BASE64_INVALID', message: 'base64 value contains internal whitespace' };
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    return { ok: false, code: 'BASE64_INVALID', message: 'base64 value contains invalid characters or padding' };
  }
  if (value.includes('=') && value.length % 4 !== 0) {
    return {
      ok: false,
      code: 'BASE64_INVALID',
      message: 'base64 value has padding but its length is not a multiple of four',
    };
  }

  const unpadded = value.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) {
    return { ok: false, code: 'BASE64_INVALID', message: 'base64 value has an impossible length' };
  }
  const normalized = unpadded.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);

  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(Buffer.from(padded, 'base64'));
  } catch {
    return { ok: false, code: 'BASE64_INVALID', message: 'base64 value could not be decoded' };
  }
  const canonical = Buffer.from(bytes).toString('base64');
  if (canonical !== padded) {
    return {
      ok: false,
      code: 'BASE64_INVALID',
      message: 'base64 value is not canonical (invalid trailing bits or characters)',
    };
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ok: true, text, bytes };
  } catch {
    return { ok: false, code: 'UTF8_INVALID', message: 'decoded base64 bytes are not valid UTF-8' };
  }
}

export function encodeBase64Utf8(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}
