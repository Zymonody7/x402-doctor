import { decodeBase64Utf8 } from './util/base64.ts';

/**
 * Parser for x402 payment challenges.
 *
 *   - v2: base64url/base64 JSON in the `PAYMENT-REQUIRED` response header, or
 *         a challenge-shaped JSON body. Uses `amount`, CAIP-2 networks.
 *   - v1: JSON body. Uses `maxAmountRequired`, short network names.
 *
 * The parser is deliberately strict about the envelope (version, accepts
 * array) and structured about failures. Field-level validity is checked by
 * the rule engine so the report can name the exact defect.
 */

export type ChallengeSource = 'header' | 'body';
export type ProtocolVersion = 1 | 2;

export type ParseErrorCode =
  | 'HEADER_EMPTY'
  | 'BASE64_INVALID'
  | 'UTF8_INVALID'
  | 'JSON_INVALID'
  | 'BODY_EMPTY'
  | 'BODY_JSON_INVALID'
  | 'CHALLENGE_MISSING'
  | 'ROOT_NOT_OBJECT'
  | 'MISSING_X402_VERSION'
  | 'UNSUPPORTED_X402_VERSION'
  | 'ACCEPTS_NOT_ARRAY'
  | 'ACCEPTS_EMPTY'
  | 'ACCEPT_NOT_OBJECT';

export interface ParseIssue {
  code: ParseErrorCode;
  path: string;
  message: string;
}

export interface ChallengeExtra {
  present: boolean;
  raw: unknown;
  name: string | null;
  version: string | null;
}

export interface ChallengeAccept {
  index: number;
  raw: Record<string, unknown>;
  scheme: string | null;
  network: string | null;
  asset: string | null;
  payTo: string | null;
  /** Canonical amount field for the detected version (v1 maxAmountRequired, v2 amount). */
  amount: unknown;
  amountField: 'maxAmountRequired' | 'amount';
  maxTimeoutSeconds: unknown;
  extra: ChallengeExtra;
  resource: string | null;
}

export interface ParsedChallenge {
  source: ChallengeSource;
  x402Version: ProtocolVersion;
  accepts: ChallengeAccept[];
  raw: Record<string, unknown>;
}

export interface ChallengeParseResult {
  ok: boolean;
  source: ChallengeSource;
  /** Detected protocol version, or null when it is missing/unsupported. */
  version: ProtocolVersion | null;
  challenge: ParsedChallenge | null;
  errors: ParseIssue[];
  warnings: ParseIssue[];
}

export interface HttpChallengeInput {
  header?: string | null;
  bodyText?: string | null;
}

export interface HttpChallengeParseResult {
  ok: boolean;
  source: ChallengeSource | null;
  primary: ChallengeParseResult | null;
  header: ChallengeParseResult | null;
  body: ChallengeParseResult | null;
  headerPresent: boolean;
  bodyPresent: boolean;
  errors: ParseIssue[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failure(
  source: ChallengeSource,
  code: ParseErrorCode,
  path: string,
  message: string,
): ChallengeParseResult {
  return {
    ok: false,
    source,
    version: null,
    challenge: null,
    errors: [{ code, path, message }],
    warnings: [],
  };
}

function normalizeExtra(raw: unknown): ChallengeExtra {
  if (!isPlainObject(raw)) {
    return { present: raw !== undefined, raw, name: null, version: null };
  }
  return {
    present: true,
    raw,
    name: typeof raw.name === 'string' ? raw.name : null,
    version: typeof raw.version === 'string' ? raw.version : null,
  };
}

function normalizeAccept(
  index: number,
  raw: Record<string, unknown>,
  version: ProtocolVersion,
): ChallengeAccept {
  const amountField = version === 1 ? 'maxAmountRequired' : 'amount';
  return {
    index,
    raw,
    scheme: typeof raw.scheme === 'string' ? raw.scheme : null,
    network: typeof raw.network === 'string' ? raw.network : null,
    asset: typeof raw.asset === 'string' ? raw.asset : null,
    payTo: typeof raw.payTo === 'string' ? raw.payTo : null,
    amount: raw[amountField],
    amountField,
    maxTimeoutSeconds: raw.maxTimeoutSeconds,
    extra: normalizeExtra(raw.extra),
    resource: typeof raw.resource === 'string' ? raw.resource : null,
  };
}

function parseChallengeObject(
  raw: unknown,
  source: ChallengeSource,
): ChallengeParseResult {
  if (!isPlainObject(raw)) {
    return failure(source, 'ROOT_NOT_OBJECT', '$', 'challenge JSON must be an object');
  }

  const errors: ParseIssue[] = [];
  const versionRaw = raw.x402Version;
  let version: ProtocolVersion | null = null;

  if (versionRaw === undefined) {
    errors.push({
      code: 'MISSING_X402_VERSION',
      path: '$.x402Version',
      message: 'x402Version is required and must be 1 or 2',
    });
  } else if (versionRaw !== 1 && versionRaw !== 2) {
    errors.push({
      code: 'UNSUPPORTED_X402_VERSION',
      path: '$.x402Version',
      message: `unsupported x402Version ${JSON.stringify(versionRaw)}; supported versions are 1 and 2`,
    });
  } else {
    version = versionRaw;
  }

  const acceptsRaw = raw.accepts;
  const accepts: ChallengeAccept[] = [];
  if (!Array.isArray(acceptsRaw)) {
    errors.push({
      code: 'ACCEPTS_NOT_ARRAY',
      path: '$.accepts',
      message: 'accepts must be a non-empty array',
    });
  } else if (acceptsRaw.length === 0) {
    errors.push({
      code: 'ACCEPTS_EMPTY',
      path: '$.accepts',
      message: 'accepts must contain at least one payment option',
    });
  } else {
    for (let i = 0; i < acceptsRaw.length; i += 1) {
      const item = acceptsRaw[i];
      if (!isPlainObject(item)) {
        errors.push({
          code: 'ACCEPT_NOT_OBJECT',
          path: `$.accepts[${i}]`,
          message: 'each accepts entry must be an object',
        });
        continue;
      }
      if (version) accepts.push(normalizeAccept(accepts.length, item, version));
    }
  }

  if (!version || accepts.length === 0) {
    return {
      ok: false,
      source,
      version,
      challenge: null,
      errors,
      warnings: [],
    };
  }

  const challenge: ParsedChallenge = {
    source,
    x402Version: version,
    accepts,
    raw,
  };
  return {
    ok: errors.length === 0,
    source,
    version,
    challenge,
    errors,
    warnings: [],
  };
}

/** Decode and parse a base64 `PAYMENT-REQUIRED` header value. */
export function parsePaymentRequiredHeader(
  headerValue: string | null | undefined,
): ChallengeParseResult {
  if (typeof headerValue !== 'string' || headerValue.trim() === '') {
    return failure('header', 'HEADER_EMPTY', '$header', 'PAYMENT-REQUIRED header is empty or missing');
  }

  const decoded = decodeBase64Utf8(headerValue);
  if (!decoded.ok) {
    const code: ParseErrorCode = decoded.code === 'UTF8_INVALID' ? 'UTF8_INVALID' : 'BASE64_INVALID';
    return failure('header', code, '$header', `PAYMENT-REQUIRED ${decoded.message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded.text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failure('header', 'JSON_INVALID', '$header', `PAYMENT-REQUIRED decoded JSON is invalid: ${detail}`);
  }
  return parseChallengeObject(parsed, 'header');
}

/** Parse a JSON body (raw JSON text or an already-parsed value) as a challenge. */
export function parseChallengeBody(body: unknown): ChallengeParseResult {
  let value = body;
  if (typeof body === 'string') {
    if (body.trim() === '') {
      return failure('body', 'BODY_EMPTY', '$body', 'response body is empty');
    }
    try {
      value = JSON.parse(body);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return failure('body', 'BODY_JSON_INVALID', '$body', `response body is not valid JSON: ${detail}`);
    }
  }
  return parseChallengeObject(value, 'body');
}

/**
 * Parse the challenge from an HTTP response. `PAYMENT-REQUIRED` is
 * authoritative when present; a challenge-shaped JSON body is also parsed
 * (both for v1 body challenges and to allow header/body consistency checks).
 * Non-challenge error bodies next to a header are ignored.
 */
export function parseHttpChallenge(input: HttpChallengeInput): HttpChallengeParseResult {
  const headerPresent = typeof input.header === 'string';
  const bodyText = input.bodyText ?? '';
  const bodyPresent = bodyText.trim() !== '';

  let header: ChallengeParseResult | null = null;
  let body: ChallengeParseResult | null = null;

  if (headerPresent) {
    header = parsePaymentRequiredHeader(input.header);
    if (bodyPresent) {
      try {
        const parsed = JSON.parse(bodyText);
        if (
          isPlainObject(parsed) &&
          ('accepts' in parsed || 'x402Version' in parsed)
        ) {
          body = parseChallengeObject(parsed, 'body');
        }
      } catch {
        // A plain-text or HTML error body alongside a challenge header is fine.
      }
    }
  } else if (bodyPresent) {
    body = parseChallengeBody(bodyText);
  }

  const primary = header ?? body;
  const source: ChallengeSource | null = header ? 'header' : body ? 'body' : null;
  const errors: ParseIssue[] = primary
    ? primary.errors
    : [
        {
          code: 'CHALLENGE_MISSING',
          path: '$',
          message: 'response contains neither PAYMENT-REQUIRED nor an x402 challenge body',
        },
      ];

  return {
    ok: primary?.ok ?? false,
    source,
    primary,
    header,
    body,
    headerPresent,
    bodyPresent,
    errors,
  };
}
