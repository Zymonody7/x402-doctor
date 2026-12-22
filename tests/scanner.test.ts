import { test, expect, describe } from 'bun:test';
import { startMockServer } from '../src/mock.ts';
import { DoctorOperationalError } from '../src/errors.ts';
import { scanUrl, type FetchLike } from '../src/scanner.ts';
import { generatePayment } from '../src/payment.ts';
import { decodeBase64Utf8 } from '../src/util/base64.ts';
import {
  encodeChallenge,
  PIEUSD,
  v1Challenge,
  v2Accept,
  v2Challenge,
} from './helpers.ts';

async function expectOperationalError(
  promise: Promise<unknown>,
  code: string,
): Promise<DoctorOperationalError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DoctorOperationalError);
  expect((caught as DoctorOperationalError).code).toBe(code);
  return caught as DoctorOperationalError;
}

function challengeResponse(challenge: unknown, bodyText = '', status = 402): Response {
  return new Response(bodyText, {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
      'PAYMENT-REQUIRED': encodeChallenge(challenge),
    },
  });
}

describe('scanUrl report construction', () => {
  test('builds a complete unpaid report for a clean mock seller', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const report = await scanUrl({ url: mock.sellerUrl });
      expect(report.reportVersion).toBe(1);
      expect(report.tool).toEqual({ name: 'x402-doctor', version: '0.1.0' });
      expect(report.target).toEqual({ url: mock.sellerUrl, method: 'GET' });
      expect(report.scope).toEqual({
        offlineChecksOnly: true,
        onChainSettlementVerified: false,
        mockSettlementObserved: false,
      });
      expect(report.response).toMatchObject({
        status: 402,
        paymentRequiredHeaderPresent: true,
        bodyTruncated: false,
      });
      expect(report.response.bodyBytesRead).toBeGreaterThan(0);
      expect(report.challenge).toMatchObject({
        source: 'header',
        x402Version: 2,
        optionCount: 1,
        decodeErrors: [],
      });
      expect(report.challenge.options[0]).toMatchObject({
        scheme: 'exact',
        network: 'eip155:2368',
        asset: PIEUSD,
        amount: '1000000000000000',
        maxTimeoutSeconds: 60,
        extra: { name: 'pieUSD', version: '1' },
      });
      expect(report.paidProbe).toBeNull();
      expect(report.summary).toEqual({ pass: 17, warn: 0, fail: 0, total: 17, verdict: 'pass' });
      expect(report.notEvaluated).toEqual([
        expect.objectContaining({ id: 'X402-016' }),
        expect.objectContaining({ id: 'X402-017' }),
        expect.objectContaining({ id: 'X402-020' }),
        expect.objectContaining({ id: 'X402-021' }),
      ]);
    } finally {
      mock.stop();
    }
  });

  test('scans an x402 v1 body challenge without a PAYMENT-REQUIRED header', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify(v1Challenge()), {
        status: 402,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    const report = await scanUrl({ url: 'http://seller.invalid/v1/weather', fetchImpl });
    expect(report.response.paymentRequiredHeaderPresent).toBe(false);
    expect(report.challenge).toMatchObject({ source: 'body', x402Version: 1, optionCount: 1 });
    expect(report.summary).toEqual({ pass: 16, warn: 0, fail: 0, total: 16, verdict: 'pass' });
    expect(report.notEvaluated.map((entry) => entry.id)).toEqual([
      'X402-016',
      'X402-017',
      'X402-019',
      'X402-020',
      'X402-021',
    ]);
  });

  test('never sends a credential on the initial request and keeps credentials out of the report', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const requests: Array<{ url: string; init: RequestInit }> = [];
      const capturingFetch: FetchLike = async (url, init) => {
        requests.push({ url, init: init ?? {} });
        return fetch(url, init);
      };
      const report = await scanUrl({
        url: mock.sellerUrl,
        generatePayment: true,
        fetchImpl: capturingFetch,
      });
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(requests).toHaveLength(2);

      const initialHeaders = requests[0].init.headers as Record<string, string>;
      expect(initialHeaders['PAYMENT-SIGNATURE']).toBeUndefined();
      expect(initialHeaders['X-Payment']).toBeUndefined();
      expect(requests.every((entry) => entry.init.redirect === 'manual')).toBe(true);

      const paidHeaders = requests[1].init.headers as Record<string, string>;
      const credential = paidHeaders['PAYMENT-SIGNATURE'];
      expect(typeof credential).toBe('string');
      const decoded = decodeBase64Utf8(credential);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      const payload = JSON.parse(decoded.text);
      const signature: string = payload.payload.signature;
      const nonce: string = payload.payload.authorization.nonce;

      const reportJson = JSON.stringify(report);
      expect(reportJson).not.toContain(credential);
      expect(reportJson).not.toContain(signature);
      expect(reportJson).not.toContain(signature.slice(2));
      expect(reportJson).not.toContain(nonce);
      expect(report.paidProbe?.echoDetected).toBe(false);
      expect(report.paidProbe?.paymentResponseSummary?.transaction).toMatch(/^0x[0-9a-f]{64}$/);
    } finally {
      mock.stop();
    }
  });

  test('replays a supplied payment header and reports supplied-header mode', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const generated = await generatePayment({
        version: 2,
        accept: v2Accept(),
        nowSeconds: Math.floor(Date.now() / 1000),
        nonce: `0x${'44'.repeat(32)}`,
      });
      const report = await scanUrl({
        url: mock.sellerUrl,
        paymentHeader: generated.base64,
      });
      expect(report.summary).toEqual({ pass: 21, warn: 0, fail: 0, total: 21, verdict: 'pass' });
      expect(report.paidProbe).toMatchObject({
        mode: 'supplied-header',
        headerName: 'PAYMENT-SIGNATURE',
        status: 200,
        echoDetected: false,
      });
      expect(JSON.stringify(report)).not.toContain(generated.signature);
    } finally {
      mock.stop();
    }
  });
});

describe('scanUrl edge cases', () => {
  test('fails X402-001 and X402-002 (not throwing) for a 200 with no challenge', async () => {
    const fetchImpl: FetchLike = async () => new Response('', { status: 200 });
    const report = await scanUrl({ url: 'http://seller.invalid/free', fetchImpl });
    expect(report.response.status).toBe(200);
    expect(report.findings.map((finding) => `${finding.id}:${finding.status}`)).toEqual([
      'X402-001:fail',
      'X402-002:fail',
    ]);
    expect(report.notEvaluated.map((entry) => entry.id)).toContain('X402-003');
    expect(report.summary.verdict).toBe('fail');
    expect(report.response.bodyBytesRead).toBe(0);
  });

  test('reports malformed PAYMENT-REQUIRED base64 as a failed rule with structured errors', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ error: 'payment required' }), {
        status: 402,
        headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': '@@@bad@@@' },
      });
    const report = await scanUrl({ url: 'http://seller.invalid/paid', fetchImpl });
    expect(report.response.paymentRequiredHeaderPresent).toBe(true);
    expect(report.findings.map((finding) => `${finding.id}:${finding.status}`)).toEqual([
      'X402-001:fail',
      'X402-002:pass',
      'X402-018:warn',
    ]);
    expect(report.challenge.decodeErrors[0].code).toBe('BASE64_INVALID');
    expect(report.challenge.x402Version).toBeNull();
    expect(report.summary).toMatchObject({ warn: 1, fail: 1 });
  });

  test('fails X402-016/017 in the report when the paid request itself errors', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) return challengeResponse(v2Challenge());
      throw new Error('paid boom');
    };
    const report = await scanUrl({
      url: 'http://seller.invalid/paid',
      generatePayment: true,
      fetchImpl,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'55'.repeat(32)}`,
    });
    expect(report.paidProbe).toMatchObject({
      attempted: true,
      status: null,
      paymentResponseHeaderPresent: false,
      echoDetected: false,
    });
    expect(report.paidProbe?.fetchError).toContain('paid boom');
    const statuses = Object.fromEntries(report.findings.map((f) => [f.id, f.status]));
    expect(statuses['X402-016']).toBe('fail');
    expect(statuses['X402-017']).toBe('fail');
    expect(report.summary).toMatchObject({ warn: 0, fail: 2, total: 19 });
    expect(report.summary.pass).toBe(17);
  });

  test('times out hanging responses with a structured FETCH_FAILED error', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return new Promise<Response>(() => {});
      },
    });
    try {
      const error = await expectOperationalError(
        scanUrl({ url: `http://127.0.0.1:${server.port}/hang`, timeoutMs: 40 }),
        'FETCH_FAILED',
      );
      expect(error.message.toLowerCase()).toContain('timed out');
    } finally {
      server.stop(true);
    }
  });

  test('rejects invalid URLs, protocols and options without touching the network', async () => {
    await expectOperationalError(scanUrl({ url: 'not a url' }), 'INVALID_URL');
    await expectOperationalError(scanUrl({ url: 'ftp://example.com/file' }), 'INVALID_URL');
    await expectOperationalError(
      scanUrl({
        url: 'http://example.invalid',
        timeoutMs: 0,
      }),
      'INVALID_OPTIONS',
    );
    await expectOperationalError(
      scanUrl({
        url: 'http://example.invalid',
        paymentHeader: 'abc',
        generatePayment: true,
      }),
      'INVALID_OPTIONS',
    );
  });

  test('cannot generate a payment from a non-compliant challenge', async () => {
    const mock = startMockServer({ port: 0 });
    try {
      const error = await expectOperationalError(
        scanUrl({ url: mock.brokenUrl, generatePayment: true }),
        'PAYMENT_GENERATION_FAILED',
      );
      expect(error.message).toContain('offline test payment generation failed');
    } finally {
      mock.stop();
    }
  });

  test('truncates oversized bodies while still parsing the challenge header', async () => {
    let seenUrl = '';
    const fetchImpl: FetchLike = async (url) => {
      seenUrl = url;
      return challengeResponse(v2Challenge(), 'x'.repeat(500));
    };
    const report = await scanUrl({
      url: 'http://seller.invalid/paid',
      fetchImpl,
      maxBodyBytes: 100,
    });
    expect(seenUrl).toBe('http://seller.invalid/paid');
    expect(report.response).toMatchObject({
      status: 402,
      paymentRequiredHeaderPresent: true,
      bodyBytesRead: 100,
      bodyTruncated: true,
    });
    expect(report.challenge.x402Version).toBe(2);
    expect(report.summary.verdict).toBe('pass');
  });

  test('uses manual redirect handling and reports a 302 as a failed unpaid check', async () => {
    const redirects: Array<RequestInit['redirect']> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      redirects.push(init?.redirect);
      return new Response(null, {
        status: 302,
        headers: { location: 'http://evil.invalid/paid' },
      });
    };
    const report = await scanUrl({ url: 'http://seller.invalid/paid', fetchImpl });
    expect(redirects).toEqual(['manual']);
    expect(report.response.status).toBe(302);
    expect(report.findings.map((finding) => finding.id)).toEqual(['X402-001', 'X402-002']);
    expect(report.summary.fail).toBe(2);
  });

  test('records a malformed PAYMENT-RESPONSE decode error in the paid probe', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) return challengeResponse(v2Challenge());
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'PAYMENT-RESPONSE': '!!!not-base64!!!' },
      });
    };
    const report = await scanUrl({
      url: 'http://seller.invalid/paid',
      generatePayment: true,
      fetchImpl,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'66'.repeat(32)}`,
    });
    expect(report.paidProbe).toMatchObject({
      status: 200,
      paymentResponseHeaderPresent: true,
      paymentResponseSummary: null,
    });
    expect(report.paidProbe?.paymentResponseDecodeError).toContain('BASE64_INVALID');
    expect(report.paidProbe?.onChainSettlementVerified).toBe(false);
    const finding = report.findings.find((entry) => entry.id === 'X402-017')!;
    expect(finding.status).toBe('fail');
    expect(finding.message).toContain('BASE64_INVALID');
  });

  test('records fetchError and fails X402-016/017 with status null on paid timeout', async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      calls += 1;
      if (calls === 1) return challengeResponse(v2Challenge());
      // A second request that ignores abort would hang; respect the signal here.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    };
    const report = await scanUrl({
      url: 'http://seller.invalid/paid',
      generatePayment: true,
      fetchImpl,
      timeoutMs: 30,
      nowSeconds: 1_700_000_000,
      nonce: `0x${'77'.repeat(32)}`,
    });
    expect(report.paidProbe?.status).toBeNull();
    expect(report.paidProbe?.fetchError?.toLowerCase()).toContain('timed out');
    expect(report.findings.filter((finding) => finding.status === 'fail').map((finding) => finding.id)).toEqual([
      'X402-016',
      'X402-017',
    ]);
  });
});
