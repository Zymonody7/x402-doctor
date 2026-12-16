import { test, expect, describe } from 'bun:test';
import {
  parseChallengeBody,
  parseHttpChallenge,
  parsePaymentRequiredHeader,
} from '../src/parser.ts';
import {
  encodeChallenge,
  mainnetAccept,
  PIEUSD,
  USDCE,
  v1Accept,
  v1Challenge,
  v2Accept,
  v2Challenge,
} from './helpers.ts';

function base64UrlUnpadded(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url').replace(/=+$/, '');
}

describe('challenge parser', () => {
  test('parses a v2 PAYMENT-REQUIRED base64 header', () => {
    const result = parsePaymentRequiredHeader(encodeChallenge(v2Challenge()));
    expect(result.ok).toBe(true);
    expect(result.source).toBe('header');
    expect(result.version).toBe(2);
    expect(result.errors).toEqual([]);
    const challenge = result.challenge!;
    expect(challenge.x402Version).toBe(2);
    expect(challenge.accepts).toHaveLength(1);
    const accept = challenge.accepts[0];
    expect(accept.scheme).toBe('exact');
    expect(accept.network).toBe('eip155:2368');
    expect(accept.amountField).toBe('amount');
    expect(accept.amount).toBe('1000000000000000');
    expect(accept.asset).toBe(PIEUSD);
    expect(accept.payTo).toBe('0xf3717C91c424BbCF7AE96E0A105253E985c616de');
    expect(accept.maxTimeoutSeconds).toBe(60);
    expect(accept.extra.name).toBe('pieUSD');
    expect(accept.extra.version).toBe('1');
  });

  test('accepts base64url without padding in the header', () => {
    const text = JSON.stringify(v2Challenge());
    const result = parsePaymentRequiredHeader(base64UrlUnpadded(text));
    expect(result.ok).toBe(true);
    expect(result.challenge?.accepts[0].network).toBe('eip155:2368');
  });

  test('parses a v2 challenge supplied as a JSON body', () => {
    const result = parseHttpChallenge({
      header: null,
      bodyText: JSON.stringify(v2Challenge([mainnetAccept()])),
    });
    expect(result.ok).toBe(true);
    expect(result.source).toBe('body');
    expect(result.headerPresent).toBe(false);
    expect(result.primary?.challenge?.accepts[0].amount).toBe('1000');
    expect(result.primary?.challenge?.accepts[0].network).toBe('eip155:2366');
  });

  test('parses an x402 v1 JSON body using maxAmountRequired and a short network name', () => {
    const result = parseHttpChallenge({
      header: null,
      bodyText: JSON.stringify(v1Challenge()),
    });
    expect(result.ok).toBe(true);
    expect(result.source).toBe('body');
    expect(result.primary?.version).toBe(1);
    const accept = result.primary!.challenge!.accepts[0];
    expect(accept.amountField).toBe('maxAmountRequired');
    expect(accept.amount).toBe('1000000000000000');
    expect(accept.network).toBe('kite-testnet');
    expect(accept.resource).toBe('https://seller.example/v1/weather');
    expect(accept.extra.name).toBe('pieUSD');
  });

  test('PAYMENT-REQUIRED is authoritative over a non-challenge JSON error body', () => {
    const result = parseHttpChallenge({
      header: encodeChallenge(v2Challenge()),
      bodyText: JSON.stringify({ error: 'payment_required', message: 'pay up' }),
    });
    expect(result.ok).toBe(true);
    expect(result.source).toBe('header');
    expect(result.header?.ok).toBe(true);
    expect(result.body).toBeNull();
    expect(result.bodyPresent).toBe(true);
    expect(result.primary?.challenge?.x402Version).toBe(2);
  });

  test('parses both header and body challenges when both are challenge-shaped', () => {
    const challenge = v2Challenge();
    const result = parseHttpChallenge({
      header: encodeChallenge(challenge),
      bodyText: JSON.stringify(challenge),
    });
    expect(result.header?.ok).toBe(true);
    expect(result.body?.ok).toBe(true);
    expect(result.source).toBe('header');
    expect(result.primary?.challenge?.x402Version).toBe(2);
  });

  test('reports CHALLENGE_MISSING when there is no header and no body', () => {
    const result = parseHttpChallenge({ header: null, bodyText: '' });
    expect(result.ok).toBe(false);
    expect(result.primary).toBeNull();
    expect(result.source).toBeNull();
    expect(result.errors[0].code).toBe('CHALLENGE_MISSING');
  });

  test('reports structured BASE64_INVALID for a malformed header', () => {
    const result = parsePaymentRequiredHeader('not@@@base64');
    expect(result.ok).toBe(false);
    expect(result.challenge).toBeNull();
    expect(result.version).toBeNull();
    expect(result.errors[0]).toMatchObject({ code: 'BASE64_INVALID', path: '$header' });
  });

  test('rejects empty and non-canonical base64 padding', () => {
    expect(parsePaymentRequiredHeader('   ').errors[0].code).toBe('HEADER_EMPTY');
    expect(parsePaymentRequiredHeader('eyJhIjoxfQ=').errors[0].code).toBe('BASE64_INVALID');
  });

  test('reports UTF8_INVALID for base64 bytes that are not UTF-8', () => {
    const header = Buffer.from([0xff, 0xfe, 0xfd]).toString('base64');
    const result = parsePaymentRequiredHeader(header);
    expect(result.ok).toBe(false);
    expect(result.errors[0].code).toBe('UTF8_INVALID');
  });

  test('reports JSON_INVALID when base64 decodes to non-JSON text', () => {
    const header = Buffer.from('this is not json', 'utf8').toString('base64');
    const result = parsePaymentRequiredHeader(header);
    expect(result.ok).toBe(false);
    expect(result.errors[0].code).toBe('JSON_INVALID');
  });

  test('reports ROOT_NOT_OBJECT for a JSON array header', () => {
    const header = Buffer.from('[1,2,3]', 'utf8').toString('base64');
    const result = parsePaymentRequiredHeader(header);
    expect(result.ok).toBe(false);
    expect(result.errors[0].code).toBe('ROOT_NOT_OBJECT');
    expect(result.challenge).toBeNull();
  });

  test('reports MISSING_X402_VERSION and leaves version null', () => {
    const result = parseHttpChallenge({
      header: encodeChallenge({ accepts: [v2Accept()] }),
      bodyText: '',
    });
    expect(result.ok).toBe(false);
    expect(result.primary?.version).toBeNull();
    expect(result.primary?.challenge).toBeNull();
    expect(result.errors.some((issue) => issue.code === 'MISSING_X402_VERSION')).toBe(true);
    expect(result.errors.some((issue) => issue.code === 'ACCEPTS_NOT_ARRAY')).toBe(false);
  });

  test('reports UNSUPPORTED_X402_VERSION for 3 and for the string "2"', () => {
    for (const version of [3, '2']) {
      const result = parsePaymentRequiredHeader(
        encodeChallenge({ x402Version: version, accepts: [v2Accept()] }),
      );
      expect(result.ok).toBe(false);
      expect(result.version).toBeNull();
      expect(result.errors[0].code).toBe('UNSUPPORTED_X402_VERSION');
    }
  });

  test('reports ACCEPTS_NOT_ARRAY and ACCEPTS_EMPTY', () => {
    const notArray = parsePaymentRequiredHeader(
      encodeChallenge({ x402Version: 2, accepts: { scheme: 'exact' } }),
    );
    expect(notArray.errors[0].code).toBe('ACCEPTS_NOT_ARRAY');
    const empty = parsePaymentRequiredHeader(encodeChallenge({ x402Version: 2, accepts: [] }));
    expect(empty.errors[0].code).toBe('ACCEPTS_EMPTY');
    expect(empty.challenge).toBeNull();
  });

  test('keeps valid accepts while reporting ACCEPT_NOT_OBJECT for malformed entries', () => {
    const result = parsePaymentRequiredHeader(
      encodeChallenge({ x402Version: 2, accepts: [v2Accept(), 'oops', null] }),
    );
    expect(result.ok).toBe(false);
    expect(result.version).toBe(2);
    expect(result.challenge?.accepts).toHaveLength(1);
    expect(result.errors.map((issue) => issue.code)).toEqual([
      'ACCEPT_NOT_OBJECT',
      'ACCEPT_NOT_OBJECT',
    ]);
    expect(result.errors[0].path).toBe('$.accepts[1]');
    expect(result.errors[1].path).toBe('$.accepts[2]');
  });

  test('returns no challenge when every accepts entry is malformed', () => {
    const result = parsePaymentRequiredHeader(
      encodeChallenge({ x402Version: 2, accepts: ['nope'] }),
    );
    expect(result.ok).toBe(false);
    expect(result.challenge).toBeNull();
    expect(result.version).toBe(2);
    expect(result.errors[0].code).toBe('ACCEPT_NOT_OBJECT');
  });

  test('parseChallengeBody reports BODY_EMPTY and BODY_JSON_INVALID', () => {
    expect(parseChallengeBody('   ').errors[0].code).toBe('BODY_EMPTY');
    const invalid = parseChallengeBody('{not json');
    expect(invalid.errors[0].code).toBe('BODY_JSON_INVALID');
    expect(invalid.ok).toBe(false);
  });

  test('a non-challenge JSON body without a header yields missing-version and accepts errors', () => {
    const result = parseHttpChallenge({
      header: null,
      bodyText: JSON.stringify({ error: 'payment required' }),
    });
    expect(result.ok).toBe(false);
    expect(result.source).toBe('body');
    expect(result.errors.map((issue) => issue.code)).toEqual([
      'MISSING_X402_VERSION',
      'ACCEPTS_NOT_ARRAY',
    ]);
  });

  test('normalizes missing or malformed extra fields without throwing', () => {
    const result = parseHttpChallenge({
      header: encodeChallenge(
        v2Challenge([v2Accept({ extra: { name: 42, version: null } }), v2Accept({ extra: undefined })]),
      ),
      bodyText: '',
    });
    expect(result.ok).toBe(true);
    const accepts = result.primary!.challenge!.accepts;
    expect(accepts[0].extra).toMatchObject({ present: true, name: null, version: null });
    expect(accepts[1].extra).toMatchObject({ present: false, name: null, version: null });
    // Strip undefined because JSON serialization omits it before parsing.
    expect(accepts[1].raw.extra).toBeUndefined();
  });

  test('normalizes asset and network to null when non-string values are used', () => {
    const result = parseHttpChallenge({
      header: encodeChallenge(v2Challenge([v2Accept({ asset: 123, network: 2368, payTo: null })])),
      bodyText: '',
    });
    expect(result.ok).toBe(true);
    expect(result.primary!.challenge!.accepts[0]).toMatchObject({
      asset: null,
      network: null,
      payTo: null,
    });
    expect(result.primary!.challenge!.accepts[0].raw.asset).toBe(123);
  });

  test('preserves all accepts options with stable indices', () => {
    const result = parseHttpChallenge({
      header: encodeChallenge(
        v2Challenge([v2Accept({ network: 'eip155:2368', asset: PIEUSD }), mainnetAccept({ network: 'eip155:2366', asset: USDCE })]),
      ),
      bodyText: '',
    });
    expect(result.ok).toBe(true);
    expect(result.primary!.challenge!.accepts.map((accept) => accept.index)).toEqual([0, 1]);
    expect(result.primary!.challenge!.accepts.map((accept) => accept.network)).toEqual([
      'eip155:2368',
      'eip155:2366',
    ]);
  });

  test('v1 body accepts missing resource and extra without parser errors', () => {
    const result = parseHttpChallenge({
      header: null,
      bodyText: JSON.stringify(v1Challenge([v1Accept({ resource: undefined, extra: undefined })])),
    });
    expect(result.ok).toBe(true);
    expect(result.primary!.challenge!.accepts[0].resource).toBeNull();
    expect(result.primary!.challenge!.accepts[0].extra.present).toBe(false);
  });
});
