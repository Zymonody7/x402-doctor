import { test, expect, describe } from 'bun:test';
import { startMockServer } from '../src/mock.ts';
import { generatePayment } from '../src/payment.ts';
import { RULE_DEFINITIONS, type RuleFinding } from '../src/rules.ts';
import { buildScanSarif } from '../src/sarif.ts';
import { scanUrl, type FetchLike } from '../src/scanner.ts';
import { decodeBase64Utf8 } from '../src/util/base64.ts';
import {
  cleanResponseHeaders,
  encodeChallenge,
  evaluateForTest,
  statusOf,
  v1Accept,
  v1Challenge,
  validPaidProbe,
  v2Accept,
  v2Challenge,
} from './helpers.ts';

function findingOf(result: { byId: Map<string, RuleFinding> }, id: string): RuleFinding {
  const finding = result.byId.get(id);
  if (!finding) throw new Error(`missing finding ${id}`);
  return finding;
}

function paidResult(
  probeOverrides: Parameters<typeof validPaidProbe>[0] = {},
  options: { v1?: boolean; responseHeaders?: ReturnType<typeof cleanResponseHeaders> } = {},
) {
  const v1 = options.v1 ?? false;
  const headers = options.responseHeaders ?? cleanResponseHeaders();
  const probe = validPaidProbe({
    headerName: v1 ? 'X-Payment' : 'PAYMENT-SIGNATURE',
    paymentResponseHeaderName: v1 ? 'X-PAYMENT-RESPONSE' : 'PAYMENT-RESPONSE',
    responseHeaders: v1
      ? cleanResponseHeaders({ accessControlExposeHeaders: 'PAYMENT-REQUIRED, X-PAYMENT-RESPONSE' })
      : cleanResponseHeaders(),
    ...probeOverrides,
  });
  return evaluateForTest(v1 ? v1Challenge() : v2Challenge(), {
    via: v1 ? 'body' : 'header',
    paidProbe: probe,
    responseHeaders: headers,
  });
}

function challenge402Response(challenge: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: 'payment_required' }), {
    status: 402,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
      'PAYMENT-REQUIRED': encodeChallenge(challenge),
      ...extraHeaders,
    },
  });
}

function paid200Response(extraHeaders: Record<string, string> = {}, body: unknown = { ok: true }): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
      ...extraHeaders,
    },
  });
}

const settledPayload = {
  success: true,
  transaction: `0x${'ab'.repeat(32)}`,
  network: 'eip155:2368',
  mock: true,
  simulated: true,
};

describe('X402-020 paid success Cache-Control hygiene', () => {
  test('passes for no-store, private max-age=0 and no-cache with full evidence', () => {
    for (const cacheControl of ['no-store', 'private, max-age=0', 'no-cache']) {
      const result = paidResult({ responseHeaders: cleanResponseHeaders({ cacheControl }) });
      const finding = findingOf(result, 'X402-020');
      expect(finding.status).toBe('pass');
      expect(finding.evidence).toMatchObject({
        cacheControl,
        reason: 'PROTECTED',
        protectiveDirectivePresent: true,
        responseStatus: 200,
      });
      expect(Array.isArray(finding.evidence.directives)).toBe(true);
      expect(finding.evidence.directives.length).toBeGreaterThan(0);
      expect(typeof finding.evidence.guidance).toBe('string');
      expect(finding.message).toContain('付费成功响应');
      expect(result.summary.fail).toBe(0);
    }
    const noStore = paidResult({ responseHeaders: cleanResponseHeaders({ cacheControl: 'no-store' }) });
    expect(findingOf(noStore, 'X402-020').evidence.directives).toEqual(['no-store']);
    expect(findingOf(noStore, 'X402-020').evidence.reason).toBe('PROTECTED');
    expect(findingOf(noStore, 'X402-020').message).toContain('no-store');
  });

  test('warns when Cache-Control is missing or blank and never fails', () => {
    for (const cacheControl of [null, '', '   ']) {
      const result = paidResult({ responseHeaders: cleanResponseHeaders({ cacheControl }) });
      const finding = findingOf(result, 'X402-020');
      expect(finding.status).toBe('warn');
      expect(finding.evidence).toMatchObject({
        cacheControl,
        reason: 'MISSING_CACHE_CONTROL',
        directives: [],
        protectiveDirectivePresent: false,
      });
      expect(finding.message).toContain('Cache-Control');
      expect(result.summary.fail).toBe(0);
    }
  });

  test('warns for public, max-age-only, conflict and no-protective directives', () => {
    const cases: Array<[string, string]> = [
      ['public, max-age=60', 'PUBLIC_CACHEABLE'],
      ['max-age=3600', 'MAX_AGE_WITHOUT_PROTECTION'],
      ['s-maxage=120', 'MAX_AGE_WITHOUT_PROTECTION'],
      ['no-store, public', 'PUBLIC_CONFLICT'],
      ['no-transform, must-revalidate', 'NO_PROTECTIVE_DIRECTIVE'],
    ];
    for (const [cacheControl, reason] of cases) {
      const result = paidResult({ responseHeaders: cleanResponseHeaders({ cacheControl }) });
      const finding = findingOf(result, 'X402-020');
      expect(finding.status).toBe('warn');
      expect(finding.evidence).toMatchObject({ cacheControl, reason });
      expect(result.summary.fail).toBe(0);
    }
  });

  test('parses directives case-insensitively with quotes and duplicates', () => {
    const result = paidResult({
      responseHeaders: cleanResponseHeaders({
        cacheControl: '  NO-STORE, Max-Age=30, No-Cache="Set-Cookie" ',
      }),
    });
    const finding = findingOf(result, 'X402-020');
    expect(finding.status).toBe('pass');
    expect(finding.evidence).toMatchObject({
      reason: 'PROTECTED',
      directives: ['no-store', 'max-age', 'no-cache'],
      hasNoStore: true,
      hasNoCache: true,
      hasMaxAge: true,
    });
  });

  test('is not evaluated without a paid probe, on paid failure or non-2xx, or on echo', () => {
    const noProbe = evaluateForTest(v2Challenge(), { responseHeaders: cleanResponseHeaders() });
    expect(noProbe.byId.has('X402-020')).toBe(false);

    const failed = paidResult({ status: null, fetchError: 'connection refused' });
    expect(failed.byId.has('X402-020')).toBe(false);

    for (const status of [402, 500, 302]) {
      const non2xx = paidResult({ status });
      expect(non2xx.byId.has('X402-020')).toBe(false);
      expect(non2xx.byId.has('X402-021')).toBe(false);
    }

    const echo = paidResult({ echoDetected: true, echoLocations: ['body'] });
    expect(echo.byId.has('X402-020')).toBe(false);
    expect(echo.byId.has('X402-021')).toBe(false);
    expect(statusOf(echo, 'X402-016')).toBe('fail');

    const noHeaders = paidResult({ responseHeaders: null });
    expect(noHeaders.byId.has('X402-020')).toBe(false);
  });

  test('evaluates any 2xx paid status (e.g. 201) and both v1 and v2', () => {
    const created = paidResult({ status: 201 });
    expect(statusOf(created, 'X402-017')).toBe('fail');
    expect(statusOf(created, 'X402-020')).toBe('pass');
    expect(statusOf(created, 'X402-021')).toBe('pass');

    const v1 = paidResult({}, { v1: true, responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: 'X-PAYMENT-RESPONSE' }) });
    expect(statusOf(v1, 'X402-020')).toBe('pass');
    expect(statusOf(v1, 'X402-021')).toBe('pass');
  });

  test('legacy paid probe observations without responseHeaders skip X402-020/021', () => {
    const probe = validPaidProbe();
    delete (probe as { responseHeaders?: unknown }).responseHeaders;
    const result = evaluateForTest(v2Challenge(), {
      paidProbe: probe,
      responseHeaders: cleanResponseHeaders(),
    });
    expect(result.byId.has('X402-020')).toBe(false);
    expect(result.byId.has('X402-021')).toBe(false);
    expect(result.findings).toHaveLength(19);
  });
});

describe('X402-021 paid success CORS Expose-Headers hygiene', () => {
  test('is not evaluated without a non-empty Access-Control-Allow-Origin', () => {
    for (const accessControlAllowOrigin of [null, '', '   ']) {
      const result = paidResult({
        responseHeaders: cleanResponseHeaders({
          accessControlAllowOrigin,
          accessControlExposeHeaders: 'PAYMENT-REQUIRED',
        }),
      });
      expect(result.byId.has('X402-021')).toBe(false);
      expect(statusOf(result, 'X402-020')).toBe('pass');
    }
  });

  test('warns when ACAO is present but Expose-Headers is missing, empty or omits the response header', () => {
    for (const accessControlExposeHeaders of [null, '', '  ']) {
      const result = paidResult({
        responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders }),
      });
      const finding = findingOf(result, 'X402-021');
      expect(finding.status).toBe('warn');
      expect(finding.evidence).toMatchObject({
        accessControlAllowOrigin: '*',
        accessControlExposeHeaders,
        exposedHeaders: [],
        requiredExposedHeader: 'PAYMENT-RESPONSE',
        paymentResponseExposed: false,
        reason: 'MISSING_EXPOSE_HEADERS',
      });
      expect(result.summary.fail).toBe(0);
    }

    const omitted = paidResult({
      responseHeaders: cleanResponseHeaders({
        accessControlExposeHeaders: 'PAYMENT-REQUIRED, X-Trace-Id',
      }),
    });
    const finding = findingOf(omitted, 'X402-021');
    expect(finding.status).toBe('warn');
    expect(finding.evidence).toMatchObject({
      exposedHeaders: ['payment-required', 'x-trace-id'],
      paymentResponseExposed: false,
      reason: 'PAYMENT_RESPONSE_NOT_EXPOSED',
    });
  });

  test('passes case-insensitively with comma-separated and spaced expose lists', () => {
    for (const accessControlExposeHeaders of [
      'payment-response',
      'PAYMENT-RESPONSE',
      'PAYMENT-REQUIRED, Payment-Response , X-Trace-Id',
    ]) {
      const result = paidResult({
        responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders }),
      });
      const finding = findingOf(result, 'X402-021');
      expect(finding.status).toBe('pass');
      expect(finding.evidence).toMatchObject({
        requiredExposedHeader: 'PAYMENT-RESPONSE',
        paymentResponseExposed: true,
        reason: 'PAYMENT_RESPONSE_EXPOSED',
      });
      expect(finding.message).toContain('PAYMENT-RESPONSE');
    }
  });

  test('treats bare * as a warning and accepts explicit PAYMENT-RESPONSE beside *', () => {
    const wildcard = paidResult({
      responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: '*' }),
    });
    expect(findingOf(wildcard, 'X402-021')).toMatchObject({
      status: 'warn',
      evidence: { reason: 'WILDCARD_ONLY', wildcardPresent: true, wildcardAccepted: false },
    });

    const explicit = paidResult({
      responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: '*, PAYMENT-RESPONSE' }),
    });
    expect(statusOf(explicit, 'X402-021')).toBe('pass');
    expect(findingOf(explicit, 'X402-021').evidence.wildcardPresent).toBe(true);
  });

  test('v1 requires X-PAYMENT-RESPONSE and does not accept PAYMENT-RESPONSE alone', () => {
    const v2TokenOnly = paidResult(
      { responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: 'PAYMENT-REQUIRED, PAYMENT-RESPONSE' }) },
      { v1: true },
    );
    const finding = findingOf(v2TokenOnly, 'X402-021');
    expect(finding.status).toBe('warn');
    expect(finding.evidence).toMatchObject({
      requiredExposedHeader: 'X-PAYMENT-RESPONSE',
      paymentResponseExposed: false,
      reason: 'PAYMENT_RESPONSE_NOT_EXPOSED',
    });
    expect(finding.message).toContain('X-PAYMENT-RESPONSE');

    const v1Token = paidResult(
      { responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: 'x-payment-response' }) },
      { v1: true },
    );
    expect(statusOf(v1Token, 'X402-021')).toBe('pass');
    expect(findingOf(v1Token, 'X402-021').evidence.requiredExposedHeader).toBe('X-PAYMENT-RESPONSE');

    // A v2 response exposing only the v1 header name does not pass either.
    const v2WithV1Token = paidResult({
      responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: 'X-PAYMENT-RESPONSE' }),
    });
    expect(statusOf(v2WithV1Token, 'X402-021')).toBe('warn');
  });

  test('infers v1 header requirement from headerName when paymentResponseHeaderName is absent', () => {
    const probe = validPaidProbe({
      headerName: 'X-Payment',
      paymentResponseHeaderName: undefined,
      responseHeaders: cleanResponseHeaders({ accessControlExposeHeaders: 'PAYMENT-RESPONSE' }),
    });
    const result = evaluateForTest(v1Challenge(), { via: 'body', paidProbe: probe });
    const finding = findingOf(result, 'X402-021');
    expect(finding.status).toBe('warn');
    expect(finding.evidence.requiredExposedHeader).toBe('X-PAYMENT-RESPONSE');
  });
});

describe('scanUrl paid response header plumbing', () => {
  test('reads paid 200 headers separately from the 402 headers and keeps Set-Cookie out of the report', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) {
        return challenge402Response(v2Challenge(), {
          'cache-control': 'public, max-age=60',
          'set-cookie': 'challenge-cookie=secret-402; HttpOnly',
        });
      }
      return paid200Response({
        'PAYMENT-RESPONSE': encodeChallenge(settledPayload),
        'set-cookie': 'paid-cookie=super-secret-200; HttpOnly',
      });
    };
    const report = await scanUrl({
      url: 'http://seller.invalid/paid',
      generatePayment: true,
      fetchImpl,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'90'.repeat(32)}`,
    });
    // Unpaid 402 headers are shared-cacheable (X402-018 warn), paid 200 headers are clean.
    expect(report.findings.find((finding) => finding.id === 'X402-018')?.status).toBe('warn');
    expect(report.findings.find((finding) => finding.id === 'X402-020')?.status).toBe('pass');
    expect(report.findings.find((finding) => finding.id === 'X402-021')?.status).toBe('pass');
    expect(report.findings.find((finding) => finding.id === 'X402-020')?.evidence).toMatchObject({
      cacheControl: 'no-store',
      responseStatus: 200,
    });
    expect(report.findings.find((finding) => finding.id === 'X402-021')?.evidence).toMatchObject({
      accessControlExposeHeaders: 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
      requiredExposedHeader: 'PAYMENT-RESPONSE',
      paymentResponseExposed: true,
    });
    expect(report.paidProbe?.responseHeaders).toEqual({
      cacheControl: 'no-store',
      accessControlAllowOrigin: '*',
      accessControlExposeHeaders: 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
    });
    const json = JSON.stringify(report);
    expect(json).not.toContain('challenge-cookie');
    expect(json).not.toContain('paid-cookie');
    expect(json).not.toContain('super-secret-200');
    expect(json).not.toContain('secret-402');
    expect(json).not.toContain('set-cookie');
  });

  test('warns on paid 200 headers missing Cache-Control / Expose-Headers and reports notEvaluated for no ACAO', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) return challenge402Response(v2Challenge());
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'PAYMENT-RESPONSE': encodeChallenge(settledPayload) },
      });
    };
    const report = await scanUrl({
      url: 'http://seller.invalid/paid',
      generatePayment: true,
      fetchImpl,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'91'.repeat(32)}`,
    });
    expect(report.findings.find((finding) => finding.id === 'X402-020')?.status).toBe('warn');
    expect(report.findings.find((finding) => finding.id === 'X402-020')?.evidence.reason).toBe(
      'MISSING_CACHE_CONTROL',
    );
    expect(report.findings.some((finding) => finding.id === 'X402-021')).toBe(false);
    expect(report.notEvaluated).toEqual([
      expect.objectContaining({
        id: 'X402-021',
        reason: expect.stringContaining('Access-Control-Allow-Origin'),
      }),
    ]);
    expect(report.summary.fail).toBe(0);
  });

  test('marks X402-020/021 notEvaluated with concrete reasons for paid failures, non-2xx and echo', async () => {
    const runWith = async (
      paid: () => Response,
      nonceByte: string,
    ) => {
      let calls = 0;
      const fetchImpl: FetchLike = async () => {
        calls += 1;
        if (calls === 1) return challenge402Response(v2Challenge());
        return paid();
      };
      return scanUrl({
        url: 'http://seller.invalid/paid',
        generatePayment: true,
        fetchImpl,
        nowSeconds: 1_700_000_000,
        nonce: `0x${nonceByte.repeat(32)}`,
      });
    };

    const networkFailure = await runWith(() => {
      throw new Error('paid boom');
    }, '92');
    const failureReasons = new Map(
      networkFailure.notEvaluated.map((entry) => [entry.id, entry.reason]),
    );
    expect(failureReasons.get('X402-020')).toContain('支付回放请求失败');
    expect(failureReasons.get('X402-021')).toContain('支付回放请求失败');

    const non200 = await runWith(
      () => new Response('{}', { status: 402, headers: { 'cache-control': 'no-store' } }),
      '93',
    );
    const non200Reasons = new Map(non200.notEvaluated.map((entry) => [entry.id, entry.reason]));
    expect(non200Reasons.get('X402-020')).toContain('HTTP 402');
    expect(non200Reasons.get('X402-021')).toContain('HTTP 402');

    // Echo the generated credential in a header so X402-016 fails.
    let capturedCredential = '';
    let calls = 0;
    const echoFetch: FetchLike = async (_url, init) => {
      calls += 1;
      if (calls === 1) return challenge402Response(v2Challenge());
      const headers = init?.headers as Record<string, string>;
      capturedCredential = headers['PAYMENT-SIGNATURE'];
      return paid200Response({
        'PAYMENT-RESPONSE': encodeChallenge(settledPayload),
        'x-debug-echo': capturedCredential,
      });
    };
    const echoed = await scanUrl({
      url: 'http://seller.invalid/paid',
      generatePayment: true,
      fetchImpl: echoFetch,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'94'.repeat(32)}`,
    });
    expect(echoed.findings.find((finding) => finding.id === 'X402-016')?.status).toBe('fail');
    const echoReasons = new Map(echoed.notEvaluated.map((entry) => [entry.id, entry.reason]));
    expect(echoReasons.get('X402-020')).toContain('凭证回显');
    expect(echoReasons.get('X402-021')).toContain('凭证回显');
    expect(JSON.stringify(echoed)).not.toContain(capturedCredential);
  });

  test('evaluates paid header hygiene for a 201 response while X402-017 fails', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) return challenge402Response(v2Challenge());
      return new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: {
          'cache-control': 'no-store',
          'Access-Control-Allow-Origin': 'https://payer.example',
          'Access-Control-Expose-Headers': 'payment-response',
        },
      });
    };
    const report = await scanUrl({
      url: 'http://seller.invalid/paid',
      generatePayment: true,
      fetchImpl,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'95'.repeat(32)}`,
    });
    expect(report.findings.find((finding) => finding.id === 'X402-017')?.status).toBe('fail');
    expect(report.findings.find((finding) => finding.id === 'X402-020')?.status).toBe('pass');
    expect(report.findings.find((finding) => finding.id === 'X402-021')?.status).toBe('pass');
  });
});

describe('local mock paid success header hygiene end-to-end', () => {
  test('clean v2 seller passes X402-020/021 on the paid 200 response', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const report = await scanUrl({ url: mock.sellerUrl, generatePayment: true });
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.notEvaluated).toEqual([]);
      expect(report.findings.find((finding) => finding.id === 'X402-020')).toMatchObject({
        status: 'pass',
        evidence: {
          cacheControl: 'no-store',
          reason: 'PROTECTED',
          responseStatus: 200,
        },
      });
      expect(report.findings.find((finding) => finding.id === 'X402-021')).toMatchObject({
        status: 'pass',
        evidence: {
          accessControlAllowOrigin: '*',
          requiredExposedHeader: 'PAYMENT-RESPONSE',
          paymentResponseExposed: true,
          reason: 'PAYMENT_RESPONSE_EXPOSED',
        },
      });
      expect(report.paidProbe?.responseHeaders).toEqual({
        cacheControl: 'no-store',
        accessControlAllowOrigin: '*',
        accessControlExposeHeaders: 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
      });
    } finally {
      mock.stop();
    }
  });

  test('clean v1 seller passes X402-020/021 with X-PAYMENT-RESPONSE exposed', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const report = await scanUrl({ url: mock.v1SellerUrl, generatePayment: true });
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.findings.find((finding) => finding.id === 'X402-020')).toMatchObject({
        status: 'pass',
        evidence: { cacheControl: 'no-store' },
      });
      expect(report.findings.find((finding) => finding.id === 'X402-021')).toMatchObject({
        status: 'pass',
        evidence: {
          requiredExposedHeader: 'X-PAYMENT-RESPONSE',
          paymentResponseExposed: true,
        },
      });
      expect(report.paidProbe?.responseHeaders).toEqual({
        cacheControl: 'no-store',
        accessControlAllowOrigin: '*',
        accessControlExposeHeaders:
          'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE',
      });
    } finally {
      mock.stop();
    }
  });

  test('sloppy seller warns on both 402 and paid 200 hygiene without failing', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const unpaid = await scanUrl({ url: mock.sloppyUrl });
      expect(unpaid.summary).toEqual({ pass: 15, warn: 2, fail: 0, total: 17, verdict: 'warn' });
      expect(unpaid.notEvaluated.map((entry) => entry.id)).toEqual([
        'X402-016',
        'X402-017',
        'X402-020',
        'X402-021',
      ]);

      const paid = await scanUrl({ url: mock.sloppyUrl, generatePayment: true });
      expect(paid.summary).toEqual({ pass: 17, warn: 4, fail: 0, total: 21, verdict: 'warn' });
      expect(paid.notEvaluated).toEqual([]);
      const statuses = Object.fromEntries(
        paid.findings.map((finding) => [finding.id, finding.status]),
      );
      expect(statuses['X402-018']).toBe('warn');
      expect(statuses['X402-019']).toBe('warn');
      expect(statuses['X402-020']).toBe('warn');
      expect(statuses['X402-021']).toBe('warn');
      expect(paid.findings.find((finding) => finding.id === 'X402-020')?.evidence).toMatchObject({
        cacheControl: 'public, max-age=60',
        reason: 'PUBLIC_CACHEABLE',
        responseStatus: 200,
      });
      expect(paid.findings.find((finding) => finding.id === 'X402-021')?.evidence).toMatchObject({
        accessControlAllowOrigin: '*',
        accessControlExposeHeaders: null,
        requiredExposedHeader: 'PAYMENT-RESPONSE',
        reason: 'MISSING_EXPOSE_HEADERS',
      });
    } finally {
      mock.stop();
    }
  });

  test('leaky seller still fails X402-016 and skips paid header hygiene because of echo', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const report = await scanUrl({ url: mock.leakyUrl, generatePayment: true });
      expect(report.summary).toEqual({ pass: 18, warn: 0, fail: 1, total: 19, verdict: 'fail' });
      expect(report.findings.find((finding) => finding.id === 'X402-016')?.status).toBe('fail');
      expect(report.notEvaluated).toEqual([
        expect.objectContaining({
          id: 'X402-020',
          reason: expect.stringContaining('凭证回显'),
        }),
        expect.objectContaining({
          id: 'X402-021',
          reason: expect.stringContaining('凭证回显'),
        }),
      ]);
    } finally {
      mock.stop();
    }
  });

  test('direct paid fetches expose compliant headers on v2/v1 and poor headers on sloppy', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const generatedV2 = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
        nonce: `0x${'96'.repeat(32)}`,
      });
      const clean = await fetch(mock.sellerUrl, {
        headers: { 'PAYMENT-SIGNATURE': generatedV2.base64 },
      });
      expect(clean.status).toBe(200);
      expect(clean.headers.get('cache-control')).toBe('no-store');
      expect(clean.headers.get('access-control-allow-origin')).toBe('*');
      expect(clean.headers.get('access-control-expose-headers')).toBe(
        'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
      );

      const generatedV1 = await generatePayment({
        version: 1,
        accept: v1Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
        nonce: `0x${'97'.repeat(32)}`,
      });
      const v1 = await fetch(mock.v1SellerUrl, { headers: { 'X-Payment': generatedV1.base64 } });
      expect(v1.status).toBe(200);
      expect(v1.headers.get('cache-control')).toBe('no-store');
      expect(v1.headers.get('access-control-allow-origin')).toBe('*');
      expect(v1.headers.get('access-control-expose-headers')).toContain('X-PAYMENT-RESPONSE');
      expect(v1.headers.get('x-payment-response')).not.toBeNull();

      const generatedSloppy = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
        nonce: `0x${'98'.repeat(32)}`,
      });
      const sloppy = await fetch(mock.sloppyUrl, {
        headers: { 'PAYMENT-SIGNATURE': generatedSloppy.base64 },
      });
      expect(sloppy.status).toBe(200);
      expect(sloppy.headers.get('cache-control')).toBe('public, max-age=60');
      expect(sloppy.headers.get('access-control-allow-origin')).toBe('*');
      expect(sloppy.headers.get('access-control-expose-headers')).toBeNull();
    } finally {
      mock.stop();
    }
  });
});

describe('SARIF and catalog coverage for paid response hygiene rules', () => {
  test('catalog has 21 ordered rules and X402-020/021 are paid-probe warn-only heuristics', () => {
    expect(RULE_DEFINITIONS).toHaveLength(21);
    const ids = RULE_DEFINITIONS.map((definition) => definition.id);
    expect(ids).toEqual(
      Array.from({ length: 21 }, (_, index) => `X402-${String(index + 1).padStart(3, '0')}`),
    );
    const byId = new Map(RULE_DEFINITIONS.map((definition) => [definition.id, definition]));
    expect(byId.get('X402-020')).toMatchObject({ group: 'headers', when: 'paid-probe' });
    expect(byId.get('X402-021')).toMatchObject({ group: 'headers', when: 'paid-probe' });
    expect(byId.get('X402-020')?.summary).toContain('not an x402 spec requirement');
    expect(byId.get('X402-021')?.summary).toContain('not an x402 spec requirement');
    expect(byId.get('X402-021')?.summary).toContain('X-PAYMENT-RESPONSE');
  });

  test('SARIF emits X402-020/021 warnings with warning defaultConfiguration level', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const report = await scanUrl({ url: mock.sloppyUrl, generatePayment: true });
      const sarif = buildScanSarif(report);
      const run = sarif.runs[0];
      expect(run.results.map((result) => result.ruleId)).toEqual([
        'X402-018',
        'X402-019',
        'X402-020',
        'X402-021',
      ]);
      expect(run.results.map((result) => result.level)).toEqual([
        'warning',
        'warning',
        'warning',
        'warning',
      ]);
      expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([
        'X402-018',
        'X402-019',
        'X402-020',
        'X402-021',
      ]);
      expect(run.tool.driver.rules.map((rule) => rule.defaultConfiguration.level)).toEqual([
        'warning',
        'warning',
        'warning',
        'warning',
      ]);
      const definitions = new Map(RULE_DEFINITIONS.map((definition) => [definition.id, definition]));
      for (const rule of run.tool.driver.rules) {
        const definition = definitions.get(rule.id)!;
        expect(rule.shortDescription.text).toBe(definition.title);
        expect(rule.fullDescription.text).toBe(definition.summary);
      }
      const findingsById = new Map(report.findings.map((finding) => [finding.id, finding]));
      expect(findingsById.get('X402-020')).toMatchObject({
        status: 'warn',
        evidence: { responseStatus: 200, cacheControl: 'public, max-age=60' },
      });
      expect(findingsById.get('X402-021')).toMatchObject({
        status: 'warn',
        evidence: { responseStatus: 200, requiredExposedHeader: 'PAYMENT-RESPONSE' },
      });
      const rule020 = run.tool.driver.rules.find((rule) => rule.id === 'X402-020')!;
      const rule021 = run.tool.driver.rules.find((rule) => rule.id === 'X402-021')!;
      expect(rule020.properties).toMatchObject({ group: 'headers', when: 'paid-probe' });
      expect(rule021.properties).toMatchObject({ group: 'headers', when: 'paid-probe' });
      const result020 = run.results.find((result) => result.ruleId === 'X402-020')!;
      expect(result020.properties).toMatchObject({ status: 'warn', httpStatus: 402 });
    } finally {
      mock.stop();
    }
  });

  test('SARIF emits no results for a fully clean paid scan', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const report = await scanUrl({ url: mock.sellerUrl, generatePayment: true });
      const sarif = buildScanSarif(report);
      expect(sarif.runs[0].results).toEqual([]);
      expect(sarif.runs[0].tool.driver.rules).toEqual([]);
    } finally {
      mock.stop();
    }
  });

  test('SARIF paid response headers do not leak raw credentials or Set-Cookie', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) return challenge402Response(v2Challenge());
      return paid200Response({
        'PAYMENT-RESPONSE': encodeChallenge(settledPayload),
        'set-cookie': 'sid=do-not-leak; HttpOnly',
      });
    };
    const report = await scanUrl({
      url: 'http://seller.invalid/paid',
      generatePayment: true,
      fetchImpl,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'99'.repeat(32)}`,
    });
    const sarifText = JSON.stringify(buildScanSarif(report));
    expect(sarifText).not.toContain('do-not-leak');
    expect(sarifText).not.toContain('set-cookie');
    // Decode the mock payment response only to ensure its raw payload is not dumped verbatim.
    const raw = encodeChallenge(settledPayload);
    expect(sarifText).not.toContain(raw);
    const decoded = decodeBase64Utf8(encodeChallenge(settledPayload));
    expect(decoded.ok).toBe(true);
  });
});
